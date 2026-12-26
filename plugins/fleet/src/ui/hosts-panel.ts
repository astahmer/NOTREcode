import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { hostStatus } from '@notrecode/host-monitor/contracts'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { meterBar } from '@notrecode/web-plugin/meter-bar'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Duration, Effect, Option, Record, Schema, Stream } from 'effect'
import { FleetHost, fleetCandidates, fleetEnroll, fleetHostForget, fleetHosts, fleetHostSet } from '../contracts.ts'
import { HostHours } from '../allowed-hours.ts'
import type { HostAbsence } from '../host-absence.ts'
import { SshUses } from '../ssh-use.ts'

/**
 * The Fleet panel (`fleet.hosts`): every machine this coordinator knows, the way dshfiles' Hosts page and Tailscale's
 * Machines list show them — one row per host with its state in words, its name, what it is doing or waiting for, its
 * load, memory, disk and slots, and the one next step when it needs a person — and, pressed open, the controls Buildkite's agent page and dshfiles' Edit host carry: the Auto weight, a pause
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

/** What a machine's reading holds that a row draws, from `host.status`. */
const HostReading = Schema.Struct({
  host: Schema.Struct({ name: Schema.String, cores: Schema.Number }),
  cpuPercent: Schema.NullOr(Schema.Number),
  load: Schema.NullOr(Schema.Struct({ one: Schema.Number })),
  memory: Schema.NullOr(Schema.Struct({ totalBytes: Schema.Number, usedBytes: Schema.Number })),
  disk: Schema.NullOr(Schema.Struct({ totalBytes: Schema.Number, availableBytes: Schema.Number })),
  /** Why a number above is null; an older worker says nothing. */
  unavailable: Schema.optionalKey(Schema.Array(Schema.Struct({ probe: Schema.String, reason: Schema.String, hint: Schema.String }))),
})
type HostReading = typeof HostReading.Type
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
  hoursDraft: Schema.Struct({ from: Schema.String, to: Schema.String }),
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
  /** The host whose command was copied last: its button shows the check mark. */
  copiedHost: Schema.NullOr(Schema.String),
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
  /** Retry, after a first read that failed. */
  Retried: {},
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
  /** One end of the allowed hours typed in the opened row, `HH:MM`, or '' while the field is empty. */
  HoursDrafted: { end: Schema.Literals(['from', 'to']), time: Schema.String },
  HoursSaved: { host: Schema.String },
  /** The host may work at any time again. */
  HoursLifted: { host: Schema.String },
  /** Whether people may start threads on the host. */
  ThreadsPicked: { host: Schema.String, takesThreads: Schema.Boolean },
  Changed: {},
  JoinAsked: {},
  JoinShown: { command: Schema.String, expiresAt: Schema.Number, now: Schema.Number },
  JoinClosed: {},
  Ticked: { now: Schema.Number },
  JoinCopyAsked: {},
  HostCopyAsked: { host: Schema.String },
  /** `host` is the row whose command was copied, null for the join command. */
  Copied: { copied: Schema.Boolean, host: Schema.NullOr(Schema.String) },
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
 * Every connected host's machine (through the coordinator) and this one: asked only while a Fleet panel is open, so an idle
 * fleet samples nothing for it. Each is read as the status bar reads its machine (`host.status`): the full reading
 * (`host.metrics`) lists every process, seconds of waiting on a busy machine, and a row draws none of them.
 */
export class LoadReadings extends Command.Service<LoadReadings>()('fleet-hosts/Readings', {
  args: { workers: Schema.Array(Schema.String) },
  success: HostsMessage,
  mode: 'switch',
}) {
  static readonly read = Effect.fn('fleet hosts readings')(function* (client: KernelClient['Service'], workers: ReadonlyArray<string>) {
    const read = (input: typeof hostStatus.input.Type) =>
      client.stream(hostStatus, input).pipe(
        Stream.runHead,
        Effect.orElseSucceed(() => Option.none<HostReading>()),
      )

    return yield* Effect.all(
      [Effect.forEach(workers, worker => Effect.map(read({ worker }), reading => [worker, reading] as const), { concurrency: 4 }), read({})],
      {
        concurrency: 2,
      },
    ).pipe(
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
  })
  static readonly layer = this.toLayer(
    Effect.map(
      KernelClient,
      client =>
        ({ workers }) =>
          LoadReadings.read(client, workers),
    ),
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
export class CopyCommand extends Command.Service<CopyCommand>()('fleet-hosts/Copy', {
  args: { text: Schema.String, host: Schema.NullOr(Schema.String) },
  success: HostsMessage,
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ text, host }) => Effect.map(copyText(text), copied => HostsMessage.Copied({ copied, host }))))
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

type Tone = 'success' | 'accent' | 'warning' | 'danger' | 'muted'

/** What a row's status dot and status line say. */
interface HostStatus {
  readonly tone: Tone
  readonly label: string
}

/** The status of a host with no worker, by cause. When it was last seen stands under it, so it is not repeated here. */
const absentLabels = {
  'worker-outdated': { tone: 'warning', label: 'Needs an update' },
  'server-outdated': { tone: 'warning', label: 'Server needs an update' },
  'signed-out': { tone: 'warning', label: 'Needs enrolling' },
  'never-joined': { tone: 'muted', label: 'Not set up' },
  // It should be up and does not answer: said in words and in red, so it never reads like a machine that is away as asked.
  'not-running': { tone: 'danger', label: 'Offline · no answer' },
} as const satisfies { readonly [Cause in HostAbsence['cause']]: HostStatus }

/** The words a row's status dot and status line say. */
const statusOf = (host: FleetHost, now: number): HostStatus => {
  // A pause is a person's decision, so it shows even on a host that is not connected right now.
  if (host.paused) return { tone: 'warning', label: host.pausedUntil === null ? 'Paused until resumed' : `Paused · ${left(host.pausedUntil, now)}` }
  if (host.status === 'draining') return { tone: 'warning', label: 'Draining' }
  const absent = host.absence === null ? null : absentLabels[host.absence.cause]
  if (absent?.tone === 'warning') return absent
  if (host.status === 'offline' && host.landing.length > 0)
    return { tone: 'accent', label: `Landing · lane ${host.landing.map(gate => gate.lane).join(', ')} · no worker` }
  // Outside its hours a host is away as asked, whether or not its machine is on.
  if (host.hours?.open === false) return { tone: 'muted', label: 'Outside its hours' }
  if (absent !== null) return absent
  const free = host.slots - host.outstanding
  if (host.status === 'busy') return { tone: 'accent', label: free > 0 ? `Busy · ${free} free` : 'Busy · full' }
  return { tone: 'success', label: 'Ready' }
}

/** Paused, or outside its hours with nothing a person must fix first. */
const awayOnPurpose = (host: FleetHost) =>
  host.paused || (host.hours?.open === false && (host.absence === null || absentLabels[host.absence.cause].tone !== 'warning'))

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

/** The one line under a host's name, with the attribute that marks which fact it is. */
interface HostDetail {
  readonly mark: string
  readonly text: string
}

/** What matters most about the host now. The opened row says the rest. */
const detailOf = (host: FleetHost, titles: HostsModel['titles'], now: number): HostDetail => {
  if (host.threads.length > 0) return { mark: 'data-fleet-threads', text: `Working on ${workOf(host, titles)}` }
  if (host.hours?.open === false) return { mark: 'data-fleet-hours-line', text: host.hours.words }
  if (!host.connected && host.usedOverSsh !== null) return { mark: 'data-fleet-ssh-use', text: sshUseOf(host.usedOverSsh, now) }
  if (host.note !== '') return { mark: 'data-fleet-note', text: host.note }
  if (host.usedOverSsh !== null) return { mark: 'data-fleet-ssh-use', text: sshUseOf(host.usedOverSsh, now) }
  if (host.hours !== null) return { mark: 'data-fleet-hours-line', text: host.hours.words }
  return { mark: 'data-fleet-resources', text: resourcesOf(host) }
}
const workOf = (host: FleetHost, titles: HostsModel['titles']) => host.threads.map(id => titles[id] || id.slice(0, 8)).join(', ')
const sshUseOf = (use: NonNullable<FleetHost['usedOverSsh']>, now: number) => `${SshUses.words(use)} · ${ago(use.at, now)}`

/**
 * The row's one button: the next step for a machine that needs a person, Pause or Resume for one that does not.
 * Outside its hours a machine gets no work anyway, so its row has none; the opened row still pauses it.
 */
const nextStepOf = (host: FleetHost): 'resume' | 'pause' | 'set-up' | 'update' | 'reconnect' | null => {
  if (host.paused) return 'resume'
  if (awayOnPurpose(host)) return null
  if (host.absence === null) return 'pause'
  if (host.absence.cause === 'never-joined' || host.absence.cause === 'signed-out') return 'set-up'
  return host.absence.cause === 'not-running' ? 'reconnect' : 'update'
}

/** One scale for every health meter: green, amber from 80 %, red from 90 %. A disk at 69 % needs nothing, so it is not amber. */
const meterThresholds = { warning: 0.8, danger: 0.9 }
const percent = (share: number) => `${Math.round(share)}%`

/**
 * One row's meters, Beszel's All Systems columns: CPU, memory, load over the cores, disk used, and the slots busy. A
 * column a host cannot fill keeps its cell, empty, so the columns line up down the list; a paused host has no free slot.
 */
const meterColumns = [
  { kind: 'cpu', label: 'CPU' },
  { kind: 'memory', label: 'Memory' },
  { kind: 'load', label: 'Load' },
  { kind: 'disk', label: 'Disk' },
  { kind: 'slots', label: 'Slots' },
] as const

/** The probes whose failure empties a column: a Mac's full reading, all an older worker answers, takes several from one program. */
const columnProbes = { cpu: ['cpu', 'processes'], memory: ['memory', 'cpu'], load: ['load', 'cpu'], disk: ['disk'] }

/** Why a machine's column is empty, in words: what its reading says, or what would make an older worker say it. */
const missingOf = (kind: keyof typeof columnProbes, unavailable: HostReading['unavailable']): string => {
  const failure = columnProbes[kind].flatMap(probe => unavailable?.filter(entry => entry.probe === probe) ?? [])[0]
  return failure === undefined
    ? 'That machine sent no number and did not say why. Update NOTREcode on it to see the reason.'
    : `${failure.reason}. ${failure.hint}`.replaceAll('`', '')
}

/** The slots a row draws, or why it has none to draw. */
type RowSlots = { readonly outstanding: number; readonly slots: number } | { readonly none: string }

const slotsOf = (host: FleetHost): RowSlots => {
  if (!host.connected) return { none: 'Not connected, so it takes no work.' }
  if (host.paused) return { none: 'Paused, so it takes no work.' }
  if (host.hours?.open === false) return { none: 'Outside its hours, so it takes no work.' }
  return host.slots === 0 ? { none: 'It offers no slots, so it takes no work.' } : { outstanding: host.outstanding, slots: host.slots }
}

/** Columns empty for the same reason share one line: `CPU, Memory and Load: …`. */
const missingLines = (entries: ReadonlyArray<{ readonly label: string; readonly missing: string | null }>): ReadonlyArray<string> => {
  const labels = new Map<string, ReadonlyArray<string>>()
  for (const { label, missing } of entries) if (missing !== null) labels.set(missing, [...(labels.get(missing) ?? []), label])
  return [...labels].map(([reason, names]) => `${names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`}: ${reason}`)
}

const metersOf = (reading: HostReading | null, noReading: string, slots: RowSlots) => {
  const slotsMeasure = 'none' in slots ? null : { value: slots.outstanding, max: slots.slots, text: `${slots.outstanding}/${slots.slots}` }
  const slotsMissing = 'none' in slots ? slots.none : null
  if (reading === null)
    return meterColumns.map(column =>
      column.kind === 'slots' ? { ...column, measure: slotsMeasure, missing: slotsMissing } : { ...column, measure: null, missing: noReading },
    )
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
    load:
      reading.load === null || reading.host.cores === 0
        ? null
        : { value: reading.load.one, max: reading.host.cores, text: `${reading.load.one.toFixed(1)}/${reading.host.cores}` },
    disk:
      reading.disk === null || reading.disk.totalBytes === 0
        ? null
        : {
            value: reading.disk.totalBytes - reading.disk.availableBytes,
            max: reading.disk.totalBytes,
            text: percent(((reading.disk.totalBytes - reading.disk.availableBytes) / reading.disk.totalBytes) * 100),
          },
  }
  return meterColumns.map(column => {
    if (column.kind === 'slots') return { ...column, measure: slotsMeasure, missing: slotsMissing }
    const measure = measures[column.kind]
    return { ...column, measure, missing: measure === null ? missingOf(column.kind, reading.unavailable) : null }
  })
}

const mono = { fontFamily: 'mono', fontSize: 'xs' } as const
// Lucide's copy and check, filled by the text colour: GitHub's and Tailscale's icon in the command's corner.
const copyIcon = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='14' height='14' x='8' y='8' rx='2'/%3E%3Cpath d='M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'/%3E%3C/svg%3E")`
const checkIcon = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E")`
const chevronIcon = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m9 18 6-6-6-6'/%3E%3C/svg%3E")`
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
  count: css.class({ color: 'fg-muted', fontSize: 'sm' }),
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
    gridColumn: '2',
    gridRow: '1',
    justifySelf: 'end',
    minWidth: '5rem',
    marginBlock: 1,
    marginRight: 2,
    phone: { position: 'absolute', top: 0, right: 0 },
    paneNarrow: { position: 'absolute', top: 0, right: 0 },
  }),
  // A table row on a wide screen, Beszel's: the host, its status, then its meters in the same columns on every row; a phone stacks them.
  row: css.class({
    display: 'grid',
    // Under the action too, so the hover reaches the end of the row; the padding keeps the text out of the action's column.
    gridColumn: '1 / -1',
    gridRow: '1',
    gridTemplateColumns: '10px minmax(0, 12.5rem) minmax(0, 8rem) minmax(0, 1fr)',
    alignItems: 'start',
    columnGap: 1.25,
    rowGap: 0.25,
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '44px',
    paddingBlock: 1,
    paddingLeft: 2,
    $raw: { paddingRight: 'calc(6rem + 16px)' },
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'sans',
    fontSize: 'base',
    // This machine's row is a plain element and the others are buttons: without it only the first inherits the page's line height.
    lineHeight: 'snug',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { gridTemplateColumns: '10px minmax(0, 1fr)', $raw: { paddingRight: '16px' } },
    paneTable: { gridTemplateColumns: '10px minmax(0, 1fr)' },
    paneNarrow: { $raw: { paddingRight: '16px' } },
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
    danger: css.class({ backgroundColor: 'danger' }),
    muted: css.class({ backgroundColor: 'fg-subtle' }),
  } satisfies Record<Tone, string>,
  // A ring, not a filled dot: nothing runs on a machine that was never set up.
  dotRing: css.class({ boxSizing: 'border-box', borderWidth: '2px', borderStyle: 'solid', borderColor: 'fg-subtle' }),
  main: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  nameRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    phone: { $raw: { minHeight: '44px', paddingRight: '6rem' } },
    paneNarrow: { $raw: { minHeight: '44px', paddingRight: '6rem' } },
  }),
  name: css.class({ minWidth: 0, fontWeight: 'semibold', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }),
  chevron: css.class(glyph, { flexShrink: 0, color: 'fg-muted', maskImage: chevronIcon }),
  chevronOpen: css.class({ transform: 'rotate(90deg)' }),
  // Two lines before it is cut: the column is narrow on a wide pane, where the meters take the room.
  detail: css.class({
    color: 'fg-muted',
    fontSize: 'base',
    overflow: 'hidden',
    overflowWrap: 'anywhere',
    $raw: { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: '2' },
  }),
  // The status in words over when it was last seen, in the same place on every row: Tailscale's Machines list.
  state: css.class({
    display: 'flex',
    flexDirection: 'column',
    rowGap: 0.25,
    columnGap: 1,
    minWidth: 0,
    fontSize: 'base',
    phone: { gridColumn: '2 / -1', flexDirection: 'row', flexWrap: 'wrap' },
    paneTable: { gridColumn: '2 / -1', flexDirection: 'row', flexWrap: 'wrap' },
  }),
  statusTone: {
    success: css.class({ color: 'success-ink' }),
    accent: css.class({ color: 'accent-ink' }),
    warning: css.class({ color: 'warning-ink' }),
    danger: css.class({ color: 'danger-ink' }),
    muted: css.class({ color: 'fg' }),
  } satisfies Record<Tone, string>,
  meta: css.class({ color: 'fg-muted', fontSize: 'base', overflowWrap: 'anywhere' }),
  usage: css.class({ margin: 0, color: 'fg-muted', fontSize: 'base' }),
  usageCode: css.class({ ...mono, color: 'fg', whiteSpace: 'nowrap' }),
  meters: css.class({
    display: 'grid',
    // The slots are a short count: the four resources get the width it does not need.
    gridTemplateColumns: 'repeat(4, minmax(0, 1fr)) minmax(0, 2.75rem)',
    maxWidth: '48rem',
    columnGap: 1.25,
    rowGap: 1,
    '@container (inline-size < 32rem)': { columnGap: 1 },
    phone: { gridColumn: '2 / -1', marginTop: 0.75 },
    paneTable: { gridColumn: '2 / -1', marginTop: 0.75 },
    paneNarrow: { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' },
  }),
  // With no reading there is nothing to stack under the name; the table keeps its columns.
  metersNone: css.class({ phone: { display: 'none' }, paneTable: { display: 'none' } }),
  metersStale: css.class({ opacity: 0.5 }),
  meterCell: css.class({ display: 'grid', rowGap: 0.5, minWidth: 0 }),
  // A phone or a pane too tight for the table labels each meter in its cell instead: the meters fold under the host's name.
  columnsRow: css.class({ minHeight: 'auto', paddingBlock: 0.75, phone: { display: 'none' }, paneTable: { display: 'none' } }),
  meterCellLabel: css.class({ display: 'none', color: 'fg-muted', fontSize: 'base', phone: { display: 'block' }, paneTable: { display: 'block' } }),
  // A finger has no hover: where the meters fold under the name, the reason for a dash is written below them.
  meterMissing: css.class({
    display: 'none',
    gridColumn: '1 / -1',
    color: 'fg-muted',
    fontSize: 'base',
    overflowWrap: 'anywhere',
    phone: { display: 'block' },
    paneTable: { display: 'block' },
  }),
  columnsHost: css.class({ color: 'fg-muted', fontSize: 'base' }),
  meterLabel: css.class({ color: 'fg-muted', fontSize: 'base' }),
  meterValue: css.class({
    color: 'fg',
    fontSize: 'base',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  }),
  meterDanger: css.class({ color: 'danger-ink', fontWeight: 'semibold' }),
  seen: css.class({ color: 'fg-muted', whiteSpace: 'nowrap' }),
  absence: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minWidth: 0,
    fontSize: 'base',
    color: 'fg',
  }),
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
  time: css.class({
    flex: '0 0 auto',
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
  // Inside a host's row the section is the row's own: no second border.
  joinRow: css.class({
    gridColumn: '1 / -1',
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingTop: 0.5,
    paddingBottom: 2,
    paddingRight: 2,
    $raw: { paddingLeft: '36px' },
    minWidth: 0,
    phone: { paddingLeft: 2 },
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
  hoursDraft: { from: '', to: '' },
  forget: null,
  join: null,
  candidates: null,
  candidatesAsked: false,
  chosen: null,
  copiedHost: null,
  titles: {},
  now: 0,
  renewing: false,
  readings: {},
  local: null,
}

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
/** A time field has no 24:00: midnight as an end is 00:00, which the hours read as the next day. */
const hoursDraftOf = (host: FleetHost | undefined) => {
  const allowed = host?.hours?.allowed
  return { from: allowed?.from ?? '', to: allowed === undefined ? '' : allowed.to === '24:00' ? '00:00' : allowed.to }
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
    Retried: $ => $.evolve({ error: null }).run(LoadHosts.make({ delayMillis: 0 })),
    Toggled: ($, toggled) => {
      const host = $.model.hosts?.find(candidate => candidate.id === toggled.host)
      return $.evolve({
        open: $.model.open === toggled.host ? null : toggled.host,
        draft: host?.note ?? '',
        nameDraft: host?.name ?? '',
        hoursDraft: () => hoursDraftOf(host),
        forget: null,
      })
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
    HoursDrafted: ($, drafted) => $.evolve({ hoursDraft: draft => ({ ...draft, [drafted.end]: drafted.time }) }),
    HoursSaved: ($, saved) => {
      const set = $.model.hosts?.find(host => host.id === saved.host)?.hours?.allowed
      const { from, to } = $.model.hoursDraft
      return $.run(setHost({ host: saved.host, hours: { days: set?.days ?? HostHours.days, from, to, timeZone: set?.timeZone ?? browserZone() } }))
    },
    ThreadsPicked: ($, picked) => $.run(setHost({ host: picked.host, takesThreads: picked.takesThreads })),
    HoursLifted: ($, lifted) => $.evolve({ hoursDraft: () => ({ from: '', to: '' }) }).run(setHost({ host: lifted.host, hours: null })),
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
    JoinCopyAsked: $ => ($.model.join === null ? $ : $.run(CopyCommand.make({ text: joinCommand($.model.join), host: null }))),
    HostCopyAsked: ($, asked) => {
      const command = $.model.hosts?.find(host => host.id === asked.host)?.absence?.command
      return command === undefined ? $ : $.run(CopyCommand.make({ text: command, host: asked.host }))
    },
    Copied: ($, copied) => {
      if (copied.host !== null) return $.evolve({ copiedHost: copied.copied ? copied.host : null })
      return $.model.join === null ? $ : $.evolve({ join: { ...$.model.join, copied: copied.copied } })
    },
    Ticked: ($, ticked) => {
      if ($.model.join === null) return $.evolve({ now: ticked.now })
      const expired = ticked.now >= $.model.join.expiresAt
      const next = $.evolve({ now: ticked.now, renewing: $.model.renewing || expired }).run(Tick.make())
      return expired && !$.model.renewing ? next.run(Enroll.make()) : next
    },
  },
  view: (h, model: HostsModel) => {
    const hoursField = (host: FleetHost) => {
      const allowed = host.hours?.allowed
      const set = hoursDraftOf(host)
      const { from, to } = model.hoursDraft
      const time = (end: 'from' | 'to', label: string) =>
        h.input
          .attr('type', 'time')
          .attr('aria-label', `${label} for ${host.id}`)
          .attr('data-fleet-hours', end)
          .value(model.hoursDraft[end])
          .on('input', ({ value }) => HostsMessage.HoursDrafted({ end, time: value }))
          .class(styles.time)
      return h.div.class(styles.field).children(
        h.span.class(styles.label).children('Allowed hours'),
        time('from', 'Work from'),
        h.span.class(styles.meta).children('to'),
        time('to', 'Work until'),
        h.button
          .attr('type', 'button')
          .attr('data-fleet-hours-save', host.id)
          .disabled(from === '' || to === '' || (from === set.from && to === set.to))
          .on('click', HostsMessage.HoursSaved({ host: host.id }))
          .class(buttonClasses.secondary)
          .children('Save hours'),
        ...(allowed === undefined
          ? [h.span.attr('data-fleet-hours-note', '').class(styles.meta).children('Any time; set hours to keep fleet work inside them')]
          : [
              h.button
                .attr('type', 'button')
                .attr('data-fleet-hours-lift', host.id)
                .on('click', HostsMessage.HoursLifted({ host: host.id }))
                .class(buttonClasses.secondary)
                .children('Allow any time'),
              h.span
                .attr('data-fleet-hours-note', '')
                .class(styles.meta)
                .children(`${HostHours.dayWords(allowed)}, ${allowed.timeZone} time`),
            ]),
      )
    }

    /** What the row cuts short or leaves out, in full. */
    const factsOf = (host: FleetHost) =>
      [
        { label: 'Machine', text: resourcesOf(host) },
        { label: 'Working on', text: workOf(host, model.titles) },
        { label: 'Over ssh', text: host.usedOverSsh === null ? '' : sshUseOf(host.usedOverSsh, model.now) },
      ].filter(fact => fact.text !== '')

    const controls = (host: FleetHost) =>
      h.div
        .attr('data-fleet-controls', host.id)
        .attr('id', `fleet-controls-${host.id}`)
        .class(styles.controls)
        .children(
          // A paused host, or one outside its hours, is away on purpose: it needs no advice until work may go there again.
          ...(host.absence === null || awayOnPurpose(host) || model.join?.machine === host.id ? [] : [absenceNote(host, host.absence)]),
          ...factsOf(host).map(fact =>
            h.div
              .class(styles.field)
              .children(h.span.class(styles.label).children(fact.label), h.span.attr('data-fleet-fact', fact.label).class(styles.meta).children(fact.text)),
          ),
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
            h.span.attr('data-fleet-id-line', '').class(styles.meta).children(`Id ${host.id}`),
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
          hoursField(host),
          h.div.class(styles.field).children(
            h.span.class(styles.label).children('Threads'),
            PanelParts.segmented(h, {
              label: `Threads on ${host.id}`,
              value: String(host.takesThreads),
              options: [
                { value: 'true', label: 'Allowed' },
                { value: 'false', label: 'Not for threads' },
              ],
              marker: 'data-fleet-takes-threads',
              choice: true,
              onPick: picked => HostsMessage.ThreadsPicked({ host: host.id, takesThreads: picked === 'true' }),
            }),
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

    const meters = (input: {
      readonly owner: string
      readonly reading: HostReading | null
      /** Why there is no reading at all, for a row without one. */
      readonly noReading?: string
      readonly slots: RowSlots
      readonly stale?: boolean
    }) => {
      const { owner, reading, noReading = '', slots, stale = false } = input
      const entries = metersOf(reading, noReading, slots)

      return h.div
        .attr('data-fleet-meters', reading === null ? 'none' : stale ? 'stale' : '')
        .class([styles.meters, ...(reading === null ? [styles.metersNone] : []), ...(stale ? [styles.metersStale] : [])].join(' '))
        .children(
          ...entries.map(entry => {
            const cell = h.div.attr('data-fleet-meter', entry.kind).class(styles.meterCell)
            const label = h.span.attr('aria-hidden', 'true').class(styles.meterCellLabel).children(entry.label)
            const measure = entry.measure
            if (measure === null)
              return cell.children(
                label,
                h.span
                  .attr('data-fleet-meter-value', '')
                  .attr('role', 'img')
                  .attr('aria-label', `${entry.label}: ${entry.missing}`)
                  .attr('data-tip', entry.missing ?? '')
                  .class(styles.meterValue)
                  .children('—'),
              )
            const full = entry.kind !== 'slots' && measure.value / measure.max >= meterThresholds.danger
            return cell.children(
              label,
              h.span
                .attr('data-fleet-meter-value', '')
                .class(full ? `${styles.meterValue} ${styles.meterDanger}` : styles.meterValue)
                .children(measure.text),
              meterBar(h, {
                key: `meter-${owner}-${entry.kind}`,
                value: measure.value,
                max: measure.max,
                label: entry.label,
                valueText: measure.text,
                // Full slots are a machine at work, not one in trouble.
                tone: entry.kind === 'slots' ? 'accent' : 'health',
                thresholds: meterThresholds,
                size: 'lg',
              }),
            )
          }),
          // The dashes' own labels already say it to a screen reader.
          ...missingLines(entries).map(line =>
            h.span.attr('aria-hidden', 'true').attr('data-fleet-meter-missing', '').class(styles.meterMissing).children(line),
          ),
        )
    }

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
              h.span.class(styles.columnsHost).children('Status'),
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
                  h.span.class(styles.nameRow).children(h.span.attr('data-fleet-name', '').class(styles.name).children(reading.host.name)),
                  h.span.class(styles.detail).children('This machine'),
                ),
              h.span
                .class(styles.state)
                .children(h.span.class(styles.statusTone.success).children('Ready'), h.span.class(styles.seen).children('Last seen now')),
              meters({ owner: 'local', reading, slots: { none: 'This machine hands out the work and takes none of it.' } }),
            ),
        )

    /** A command to run in a terminal, with its copy button. */
    const commandBox = (box: { readonly command: string; readonly copied: boolean; readonly mark: string; readonly asked: typeof HostsMessage.Type }) =>
      h.div.class(styles.codeBox).children(
        h.pre.class(styles.code).children(box.command),
        h.button
          .attr('type', 'button')
          .attr(box.mark, '')
          .attr('aria-label', box.copied ? 'Copied' : 'Copy the command')
          .attr('data-tip', box.copied ? 'Copied' : 'Copy')
          .on('click', box.asked)
          .class(styles.copy)
          .children(h.span.attr('aria-hidden', 'true').class(box.copied ? styles.checkGlyph : styles.copyGlyph)),
      )

    /** Why a host has no worker and what to do, first in its opened row. */
    const absenceNote = (host: FleetHost, absence: HostAbsence) =>
      h.div
        .attr('data-fleet-absence', absence.cause)
        .class(styles.absence)
        .children(
          h.span.children(absence.sentence),
          h.span.class(styles.meta).children(absence.next),
          commandBox({
            command: absence.command,
            copied: model.copiedHost === host.id,
            mark: 'data-fleet-absence-copy',
            asked: HostsMessage.HostCopyAsked({ host: host.id }),
          }),
        )

    /** The row's button. Set up, Update and Reconnect open the command that does it; nothing runs on the machine from here. */
    const nextStep = (host: FleetHost) => {
      const step = nextStepOf(host)
      if (step === null) return []
      const joining = model.join?.machine === host.id
      const asked = {
        resume: HostsMessage.Resumed({ host: host.id }),
        pause: HostsMessage.Paused({ host: host.id, minutes: 0 }),
        'set-up': joining ? HostsMessage.JoinClosed() : HostsMessage.SetUpAsked({ machine: host.id }),
        update: HostsMessage.Toggled({ host: host.id }),
        reconnect: HostsMessage.Toggled({ host: host.id }),
      }[step]
      const label = { resume: 'Resume', pause: 'Pause', 'set-up': 'Set up', update: 'Update', reconnect: 'Reconnect' }[step]
      return [
        h.button
          .attr('type', 'button')
          .attr('aria-label', `${label} ${host.name === '' ? host.id : host.name}`)
          .attr(`data-fleet-quick-${step}`, host.id)
          .on('click', asked)
          .class(`${buttonClasses.secondarySm} ${styles.quick}`)
          .children(label),
      ]
    }

    const hostRow = (host: FleetHost) => {
      const status = statusOf(host, model.now)
      const open = model.open === host.id
      const kept = host.connected ? model.readings[host.id] : undefined
      const stale = kept !== undefined && isStale(kept, model.now)
      const detail = detailOf(host, model.titles, model.now)
      const ring = host.lastSeenAt === 0 && !host.paused && status.tone === 'muted'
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
              h.span.attr('aria-hidden', 'true').class(`${styles.dot} ${ring ? styles.dotRing : styles.dotTone[status.tone]}`),
              h.span.class(styles.main).children(
                h.span.class(styles.nameRow).children(
                  h.span
                    .attr('data-fleet-name', '')
                    .class(styles.name)
                    .children(host.name === '' ? host.id : host.name),
                  h.span.attr('aria-hidden', 'true').class(open ? `${styles.chevron} ${styles.chevronOpen}` : styles.chevron),
                ),
                ...(detail.text === '' ? [] : [h.span.attr(detail.mark, '').class(styles.detail).children(detail.text)]),
              ),
              h.span.class(styles.state).children(
                h.span.attr('data-fleet-status', '').attr('data-tone', status.tone).class(styles.statusTone[status.tone]).children(status.label),
                kept !== undefined && stale
                  ? h.span
                      .attr('data-fleet-stale', '')
                      .class(styles.statusTone.warning)
                      .children(`Stale · read ${ago(kept.at, model.now)}`)
                  : h.span
                      .attr('data-fleet-seen', '')
                      .class(styles.seen)
                      .children(host.connected ? 'Last seen now' : host.lastSeenAt === 0 ? 'Never seen' : `Last seen ${ago(host.lastSeenAt, model.now)}`),
              ),
              meters({
                owner: host.id,
                reading: kept === undefined ? null : kept.reading,
                noReading: host.connected ? 'That machine has not answered yet.' : 'Not connected, so there is no number to show.',
                slots: slotsOf(host),
                stale,
              }),
            ),
          ...nextStep(host),
          ...(model.join?.machine === host.id ? [joinSection(model.join, true)] : []),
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

    const joinSection = (join: Join, inRow = false) => {
      const loopback = loopbackHost(join.command)
      const self = model.candidates?.self
      return h.section
        .attr('aria-label', 'Add a machine')
        .attr('data-fleet-join', '')
        .class(inRow ? styles.joinRow : styles.join)
        .children(
          h.span
            .attr('data-fleet-join-target', join.machine ?? '')
            .class(styles.meta)
            .children(join.machine === null ? 'On the other machine, run:' : `On ${join.machine}, run:`),
          commandBox({ command: joinCommand(join), copied: join.copied, mark: 'data-fleet-join-copy', asked: HostsMessage.JoinCopyAsked() }),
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
          ...(inRow ? [] : candidateList(model.candidates)),
        )
    }

    /** What a connected machine gets: most work stays here, so without this line an idle machine reads as a broken one. */
    const usageNote = () =>
      h.p
        .attr('data-fleet-usage', '')
        .class(styles.usage)
        .children(
          'These machines get only the work you send: “Runs on” in a new thread, ',
          h.code.class(styles.usageCode).children('notre tests run'),
          ' or ',
          h.code.class(styles.usageCode).children('notre fleet run'),
          '. Everything else, agents’ own tests included, stays on this machine.',
        )

    const hosts = model.hosts ?? []
    const here = model.local === null ? 0 : 1
    const connected = hosts.filter(host => host.connected).length + here
    const paused = hosts.filter(host => host.paused).length
    const counts = [plural(hosts.length + here, 'host'), `${connected} connected`, ...(paused === 0 ? [] : [`${paused} paused`])].join(' · ')
    const body =
      model.hosts === null
        ? model.error === null
          ? h.p.attr('role', 'status').class(styles.notice).children('Loading hosts…')
          : h.div
              .attr('data-fleet-state', 'error')
              .children(
                PanelParts.failedRead(h, { title: 'Couldn’t read the hosts. Nothing was changed.', reason: model.error, retry: HostsMessage.Retried() }),
              )
        : hosts.length === 0
          ? h.p
              .attr('role', 'status')
              .attr('data-fleet-state', 'empty')
              .class(styles.notice)
              .children('No machine has joined yet. Add a machine, then send it threads, tests and commands.')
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
        // The command for a machine already in the list stands in its own row.
        ...(model.join === null || hosts.some(host => host.id === model.join?.machine) ? [] : [joinSection(model.join)]),
        ...(model.error === null || model.hosts === null
          ? []
          : [h.p.attr('role', 'status').attr('data-fleet-state', 'error').class(styles.error).children(model.error)]),
        ...(hosts.length === 0 ? [] : [usageNote()]),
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
    CopyCommand.layer,
  ]),
)

export default { component: HostsPanel, events: IslandEvents } satisfies IslandModule
