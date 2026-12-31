import { Command, Component, Subscription, UiSchema, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { hostStatus } from '@notrecode/host-monitor/contracts'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { meterBar } from '@notrecode/web-plugin/meter-bar'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { hoverCard } from '@notrecode/web-plugin/hover-card'
import { HoverIntent, hoverIntent, LeftAt } from '@notrecode/web-plugin/hover-intent'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Menu } from '@notrecode/web-plugin/menu'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Duration, Effect, Option, Queue, Record, Schema, Stream } from 'effect'
import {
  FleetHost,
  fleetCandidates,
  fleetEnroll,
  fleetHostForget,
  fleetHosts,
  fleetHostSet,
  fleetHostTools,
  fleetToolsUpdate,
  fleetToolsUpdateAll,
  fleetToolsUpdateStop,
  type HostTool,
  type HostToolsPlan,
  HostToolsReport,
  type HostToolsUpdate,
  type ToolPlanStep,
  type ToolUpdateStep,
} from '../contracts.ts'
import { HostHours } from '../allowed-hours.ts'
import type { HostAbsence } from '../host-absence.ts'
import { SshUses } from '../ssh-use.ts'
import { UpdateWords } from './update-words.ts'

/**
 * The Fleet panel (`fleet.machines`): every machine this coordinator knows, the way dshfiles' Hosts page and Tailscale's
 * Machines list show them — one row per host with its state in words, its name, what it is doing or waiting for, its
 * load, memory, disk and slots, and the one next step when it needs a person. Pressed open it is one view, as Linear
 * and Tailscale lay out one thing's page: its facts, its settings, each on one line that opens its own editor, and what
 * it does now; its tools stand beside them while one needs a person, and are one line below them otherwise. Pause sits
 * on the row, the rare actions (rename, copy its id, Remove, previewed first, golden rule 17) behind its dots. "Add a
 * machine" issues an enrollment token and shows the one command to run on the other machine, counting down to the
 * lifetime the coordinator enforces and replaced once it runs out, as GitHub's device-code page never leaves an expired
 * code on screen. The tools stand one line each as GitHub lists a commit's checks: what needs a person first, with its
 * version and what it lacks, and the fine ones behind one line; a line's next step opens beside it under a resting
 * pointer (Linear's hover card) and under it when pressed. Updating them shows the plan first, in the place of the
 * list, as Terraform shows a saved plan: that plan is what one press approves, for this machine or, above the list, for
 * every one. Every control is a fleet operation, so the CLI and agents do the same.
 */

const pollMillis = 5_000
// The Host panel shows 60 two-second readings. Fleet samples only on its existing five-second poll.
const historyPoints = 120_000 / pollMillis
const tickMillis = 1_000
const pauses = [
  { label: '1 hour', minutes: 60 },
  { label: '8 hours', minutes: 480 },
  { label: '1 day', minutes: 1_440 },
  { label: 'Until resumed', minutes: 0 },
] as const
const weights = [
  { weight: 1, label: 'Normal' },
  { weight: 2, label: 'Double' },
  { weight: 4, label: 'Four times' },
] as const
/** The row of the machine this server runs on: it hands out the work and is no host of the fleet. */
const localId = 'local'

const ToolsPlan = fleetToolsUpdate.output
/** The plan on screen: `host` is null for every machine, `answer` null while it is read. */
const PlanShown = Schema.Struct({
  host: Schema.NullOr(Schema.String),
  answer: Schema.NullOr(ToolsPlan),
  /** Approved, and not answered yet. */
  starting: Schema.Boolean,
  /** The approved plan was no longer true: nothing started, and this is the new one. */
  changed: Schema.Boolean,
})
const RowMenu = Schema.Struct({ host: Schema.String, kind: Schema.Literals(['pause', 'more']) })
const Editor = Schema.Literals(['name', 'hours', 'note'])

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

/** What a machine's reading holds that a row draws, from `machine.status`. */
const HostReading = Schema.Struct({
  host: Schema.Struct({ name: Schema.String, cores: Schema.Number, platform: Schema.optionalKey(Schema.String) }),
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
  /** What forgetting the open host would remove, as fleet.hostForget previewed it; null until Remove is pressed. */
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
  history: Schema.Array(Schema.Struct({ at: Schema.Number, hosts: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.NullOr(Schema.Number))) })),
  /** The coordinator's machine, which runs no fleet work but carries the server: null until read or when nothing reads it. */
  local: Schema.NullOr(HostReading),
  /** Each host's tools as last read, by host id. */
  tools: Schema.Record(Schema.String, HostToolsReport),
  /** The tools of the machine this server runs on, which the others are held against. */
  here: Schema.NullOr(HostToolsReport),
  plan: Schema.NullOr(PlanShown),
  /** The open menu of a row: how long to pause, or its rare actions. */
  menu: Schema.NullOr(RowMenu),
  /** The setting of the open host whose editor is unfolded. */
  editing: Schema.NullOr(Editor),
  /** The host whose Check again waits for its answer. */
  toolsAsked: Schema.NullOr(Schema.String),
  /** The tool of the open host whose next step is unfolded under its line. */
  toolOpen: Schema.NullOr(Schema.String),
  /** The open host's fine tools are listed too. */
  fineOpen: Schema.Boolean,
  /** The tool line the pointer rests on; only a pointer that hovers opens its card. */
  hover: HoverIntent,
  canHover: Schema.Boolean,
})
type HostsModel = typeof HostsModel.Type

export const HostsMessage = UiSchema.TaggedEnum({
  /** `tools` is absent when only that read failed: the last known ones stay. */
  Seen: {
    hosts: Schema.Array(FleetHost),
    now: Schema.Number,
    tools: Schema.optionalKey(Schema.Array(HostToolsReport)),
    here: Schema.optionalKey(HostToolsReport),
  },
  Titled: { titles: Schema.Record(Schema.String, Schema.String) },
  Read: { readings: Schema.Record(Schema.String, HostReading), missed: Schema.Array(Schema.String), at: Schema.Number, local: Schema.NullOr(HostReading) },
  Failed: { message: Schema.String },
  /** Retry, after a first read that failed. */
  Retried: {},
  Toggled: { host: Schema.String },
  ToolsAsked: { host: Schema.String },
  /** `asked` is the host whose Check again this answers, null for the look an opened row takes. */
  ToolsSeen: { reports: Schema.Array(HostToolsReport), asked: Schema.NullOr(Schema.String), now: Schema.Number, here: Schema.optionalKey(HostToolsReport) },
  ToolsFailed: { message: Schema.String },
  ToolToggled: { tool: Schema.String },
  FineToggled: {},
  HoverCapable: { yes: Schema.Boolean },
  ToolPointed: { tool: Schema.String },
  ToolRested: { tool: Schema.String },
  ToolLeft: { tool: Schema.String, at: LeftAt },
  ToolCardClosed: {},
  /** Update all: `host` is one machine, null every one. Shows what it would do. */
  PlanAsked: { host: Schema.NullOr(Schema.String) },
  /** `approved` is the answer to the confirm, not to the look. */
  Planned: { host: Schema.NullOr(Schema.String), approved: Schema.Boolean, plan: ToolsPlan },
  PlanFailed: { message: Schema.String },
  PlanApproved: {},
  PlanClosed: {},
  /** Cancels what waits, ends what runs after its tool, dismisses a result. */
  UpdateEnded: { hosts: Schema.Array(Schema.String) },
  /** Copies a line; `key` names its button, which then shows the check mark. */
  TextCopyAsked: { key: Schema.String, text: Schema.String },
  MenuToggled: { menu: Schema.NullOr(RowMenu) },
  MenuPicked: { host: Schema.String, value: Schema.String },
  /** Unfolds a setting's editor, or folds it. */
  EditToggled: { editor: Editor },
  Drafted: { text: Schema.String },
  NameDrafted: { text: Schema.String },
  NameSaved: { host: Schema.String },
  ForgetPreviewed: { host: Schema.String, summary: Schema.String },
  ForgetConfirmed: { host: Schema.String },
  ForgetCancelled: {},
  Weighted: { host: Schema.String, weight: FleetHost.fields.weight },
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

const hereOf = ({ here }: typeof fleetHostTools.output.Type) => (here === undefined ? {} : { here })

const failed = (error: unknown) => HostsMessage.Failed({ message: describeError(error) })

/** `fleet.machines`, after `delayMillis`: one loop per panel, since `switch` drops the pending read when a change reloads. */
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
          Effect.andThen(Effect.all([client.invoke(fleetHosts, {}), Effect.option(client.invoke(fleetHostTools, {}))], { concurrency: 2 })),
          Effect.flatMap(([output, tools]) =>
            Effect.map(Clock.currentTimeMillis, now =>
              HostsMessage.Seen({ hosts: output.hosts, now, ...(Option.isSome(tools) ? { tools: tools.value.hosts, ...hereOf(tools.value) } : {}) }),
            ),
          ),
          Effect.catch(error => Effect.succeed(failed(error))),
        )
    }),
  )
}

/** `fleet.hostTools` for one host, or with null for all of them and this machine: `stale` when a row opens, `now` for Check again. */
export class CheckTools extends Command.Service<CheckTools>()('fleet-hosts/CheckTools', {
  args: { host: Schema.NullOr(Schema.String), check: Schema.Literals(['stale', 'now']) },
  success: HostsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ host, check }) =>
        client.invoke(fleetHostTools, host === null ? { check } : { host, check }).pipe(
          Effect.flatMap(output =>
            Effect.map(Clock.currentTimeMillis, now =>
              HostsMessage.ToolsSeen({ reports: output.hosts, asked: check === 'now' ? host : null, now, ...hereOf(output) }),
            ),
          ),
          Effect.catch(error => Effect.succeed(HostsMessage.ToolsFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/** The plan of an update, or with `approve` its start: `host` null is every machine. */
export class PlanUpdate extends Command.Service<PlanUpdate>()('fleet-hosts/PlanUpdate', {
  args: { host: Schema.NullOr(Schema.String), approve: Schema.NullOr(Schema.String) },
  success: HostsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ host, approve }) => {
        const approval = approve === null ? {} : { approve }
        const asked = host === null ? client.invoke(fleetToolsUpdateAll, approval) : client.invoke(fleetToolsUpdate, { host, ...approval })
        return asked.pipe(
          Effect.match({
            onSuccess: plan => HostsMessage.Planned({ host, approved: approve !== null, plan }),
            onFailure: error => HostsMessage.PlanFailed({ message: describeError(error) }),
          }),
        )
      }
    }),
  )
}

/** Machine by machine, so ending an update of every machine leaves one a person started by itself alone. */
export class EndUpdate extends Command.Service<EndUpdate>()('fleet-hosts/EndUpdate', { args: { hosts: Schema.Array(Schema.String) }, success: HostsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ hosts }) =>
        Effect.forEach(hosts, host => client.invoke(fleetToolsUpdateStop, { host }), { discard: true }).pipe(
          Effect.match({ onSuccess: () => HostsMessage.Changed(), onFailure: failed }),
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
 * fleet samples nothing for it. Each is read as the status bar reads its machine (`machine.status`): the full reading
 * (`machine.metrics`) lists every process, seconds of waiting on a busy machine, and a row draws none of them.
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
const { plural } = UpdateWords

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

const lowDisk: HostStatus = { tone: 'warning', label: 'Low disk' }

/** The words a row's status dot and status line say. */
const statusOf = (host: FleetHost, now: number, report: HostToolsReport | undefined): HostStatus => {
  const update = report?.update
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
  // It takes no new work meanwhile, so its free slots would promise what it does not do.
  if (update !== undefined && UpdateWords.isLive(update)) return { tone: 'accent', label: update.state === 'waiting' ? 'Update waits' : 'Updating' }
  const free = host.slots - host.outstanding
  if (host.status === 'busy') return { tone: 'accent', label: free > 0 ? `Busy · ${free} free` : 'Busy · full' }
  // No test run or landing starts there, so it is not ready for them.
  return report?.tools.some(isLowDisk) === true ? lowDisk : { tone: 'success', label: 'Ready' }
}

/** Paused, or outside its hours with nothing a person must fix first. */
const awayOnPurpose = (host: FleetHost) =>
  host.paused || (host.hours?.open === false && (host.absence === null || absentLabels[host.absence.cause].tone !== 'warning'))

/**
 * What the host is, in one line: its platform, cores and free disk. Its meters beside it say memory and slots. The processor kind
 * is left out: a Mac's arm64 made the line longer than the room at 1280 px, and the opened machine's System line names it.
 */
const resourcesOf = (host: FleetHost) =>
  [
    host.platform === 'unknown' ? '' : host.platform,
    host.cpus > 0 ? plural(host.cpus, 'cpu') : '',
    host.freeDiskBytes === null ? '' : `${gb(host.freeDiskBytes)} free`,
  ]
    .filter(Boolean)
    .join(' · ')

/** The one line under a host's name, with the attribute that marks which fact it is. */
interface HostDetail {
  readonly mark: string
  readonly text: string
}

const toolsByHost = (reports: ReadonlyArray<HostToolsReport>) => Object.fromEntries(reports.map(report => [report.host, report]))
/** `copiedHost` for a tool's command: one check mark per command, not per machine. */
const toolCopyKey = (command: { readonly host: string; readonly tool: string }) => `${command.host} ${command.tool}`
/** `copiedHost` for a machine's id. */
const idCopyKey = (host: string) => `id ${host}`
/** `linux x64`, or nothing when it never said. */
const systemOf = (host: FleetHost) => (host.platform === 'unknown' ? '' : `${host.platform}${host.arch === 'unknown' ? '' : ` ${host.arch}`}`)

const severityOrder = { blocking: 0, warning: 1, none: 2 }
/** The tools a person should act on, the ones that stop work first. */
const problemsOf = (report: HostToolsReport | undefined): ReadonlyArray<HostTool> =>
  (report?.tools ?? []).filter(tool => tool.severity !== 'none').sort((left, right) => severityOrder[left.severity] - severityOrder[right.severity])

/** The tools a line folds away: working ones, and optional ones nobody installed. What was not read is not among them. */
const isFine = (tool: HostTool) => tool.finding === 'ok' || tool.finding === 'not-needed'
const isDisk = (tool: HostTool) => tool.tool === 'free disk'
const isLowDisk = (tool: HostTool) => isDisk(tool) && tool.finding === 'low'
const toolName = (tool: HostTool) => (isDisk(tool) ? 'Disk' : tool.tool)
const versionOf = (tool: HostTool) => {
  if (tool.version !== null) return isDisk(tool) ? `${tool.version} free` : tool.version
  if (tool.finding === 'missing' || tool.finding === 'not-needed') return 'Not installed'
  return tool.finding === 'unknown' ? 'Unknown' : 'Installed'
}

/** The end of a tool's line: what it needs, or for a fine one the oldest that works. */
const needOf = (tool: HostTool, here: string) => {
  if (tool.finding === 'not-needed') return 'not needed'
  if (tool.finding === 'older-than-here' || tool.finding === 'newer-than-here') return `${here} has ${tool.here}`
  if (tool.finding === 'unknown') return tool.version === null ? '' : 'not compared'
  if (tool.finding === 'ok') return tool.minimum === null ? '' : `works from ${tool.minimum}`
  return tool.minimum === null ? 'needed' : `needs ${tool.minimum}`
}

/** What a closed row says: the count, or the one tool in short words. Disk is no tool, so it is never counted as one. */
const attentionOf = (problems: ReadonlyArray<HostTool>, here: string) => {
  const tools = problems.filter(tool => !isDisk(tool))
  const low = tools.length < problems.length
  const [only, ...more] = tools
  if (only === undefined) return low ? 'Low disk' : null
  if (more.length > 0) return low ? `${tools.length} tools, low disk` : `${tools.length} tools need attention`
  const words = () => {
    if (only.finding === 'missing') return `${only.tool} is not installed`
    if (only.finding === 'below-minimum') return `${only.tool} is too old`
    return `${only.tool} is ${only.finding === 'newer-than-here' ? 'newer' : 'older'} than on ${here}`
  }
  return low ? `${words()}, low disk` : words()
}

/** The folded line of what needs nothing: `9 tools are fine`, `6 more are fine`; of a machine that is away, what was. */
const fineWords = (fine: ReadonlyArray<HostTool>, more: boolean, now: boolean) => {
  const tools = fine.filter(tool => !isDisk(tool)).length
  const disk = tools < fine.length
  if (more) return `${fine.length} more ${now ? (fine.length === 1 ? 'is' : 'are') : fine.length === 1 ? 'was' : 'were'} fine`
  return `${plural(tools, 'tool')}${disk ? ' and disk' : ''} ${tools === 1 && !disk ? (now ? 'is' : 'was') : now ? 'are' : 'were'} fine`
}

/** What a problem stops, where the line does not say it. */
const effectOf = (tool: HostTool) => {
  if (tool.finding === 'low') return 'No test run or landing starts there.'
  // Only a tool that must be the same on both blocks for being older or newer.
  const differs = tool.finding === 'older-than-here' || tool.finding === 'newer-than-here'
  return differs && tool.severity === 'blocking' ? `Work that uses ${tool.tool} is not sent there.` : ''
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
 * Outside its hours a machine gets no work anyway, so its row has none; the dots beside it still pause it.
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

const localSlots = { none: 'This machine hands out the work and takes none of it.' }

const sampleOf = (reading: HostReading | null, slots: RowSlots) =>
  Object.fromEntries(metersOf(reading, '', slots).map(({ kind, measure }) => [kind, measure === null ? null : measure.value / measure.max] as const))

const mono = { fontFamily: 'mono', fontSize: 'xs' } as const
// Lucide's copy and check, filled by the text colour: GitHub's and Tailscale's icon in the command's corner.
const copyIcon = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Crect width='14' height='14' x='8' y='8' rx='2'/%3E%3Cpath d='M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'/%3E%3C/svg%3E")`
const checkIcon = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M20 6 9 17l-5-5'/%3E%3C/svg%3E")`
const chevronIcon = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m9 18 6-6-6-6'/%3E%3C/svg%3E")`
const glyph = { width: '14px', height: '14px', backgroundColor: 'currentColor', maskRepeat: 'no-repeat', maskSize: 'contain' } as const

/** Buttons at the end of a title's line. */
const pushed = { display: 'inline-flex', alignItems: 'center', gap: 0.5, marginLeft: 'auto' } as const
/** A setting's or a fact's line: icon, name, value. */
const settingLine = {
  display: 'grid',
  gridTemplateColumns: '14px 6rem minmax(0, 1fr)',
  alignItems: 'center',
  columnGap: 1,
  boxSizing: 'border-box',
  width: '100%',
  minWidth: 0,
  minHeight: '32px',
  paddingBlock: 0.25,
  fontSize: 'base',
  lineHeight: 'snug',
  phone: { minHeight: 'tap' },
} as const

/** One tool's line: one row on a wide pane; on a phone the name and version over what it needs. */
const toolLine = {
  display: 'grid',
  gridTemplateColumns: '14px 5rem minmax(0, 1fr) auto 14px',
  gridTemplateAreas: '"mark name version need fold"',
  alignItems: 'center',
  columnGap: 1,
  boxSizing: 'border-box',
  width: '100%',
  minHeight: '32px',
  padding: 0,
  borderWidth: 0,
  backgroundColor: 'transparent',
  color: 'fg',
  fontFamily: 'sans',
  fontSize: 'base',
  lineHeight: 'snug',
  textAlign: 'left',
  fontVariantNumeric: 'tabular-nums',
  '&:is(button)': { cursor: 'pointer' },
  hoverable: { '&:is(button):hover': { backgroundColor: 'bg-hover' } },
  phone: {
    gridTemplateColumns: '14px 5rem minmax(0, 1fr) 14px',
    gridTemplateAreas: '"mark name version fold" ". need need fold"',
    minHeight: 'tap',
    paddingBlock: 0.5,
  },
  paneNarrow: { gridTemplateColumns: '14px 5rem minmax(0, 1fr) 14px', gridTemplateAreas: '"mark name version fold" ". need need fold"', paddingBlock: 0.5 },
} as const

const stepAreas = { gridTemplateColumns: '14px 5rem minmax(0, 1fr) auto', gridTemplateAreas: '"mark name version need"' } as const

const columnsLayout = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
  alignItems: 'start',
  columnGap: 4,
  rowGap: 2,
  minWidth: 0,
  '@container (inline-size < 44rem)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  phone: { gridTemplateColumns: 'minmax(0, 1fr)' },
} as const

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
    // The end of the scroll stays clear of the phone's round New button.
    phone: { padding: 1.5, $raw: { paddingBottom: 'calc(96px + env(safe-area-inset-bottom, 0px))' } },
  }),
  header: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, phone: { flexWrap: 'wrap' } }),
  titleRow: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, minWidth: 0 }),
  add: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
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
    gridTemplateColumns: 'minmax(0, 1fr) 8.75rem',
    alignItems: 'start',
    minWidth: 0,
    position: 'relative',
    phone: { gridTemplateColumns: 'minmax(0, 1fr)' },
    paneNarrow: { gridTemplateColumns: 'minmax(0, 1fr)' },
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  // A phone or a narrow pane sets Pause and Resume beside the name, above the meters: beside the meters they squeeze five columns into a third.
  actions: css.class({
    gridColumn: '2',
    gridRow: '1',
    justifySelf: 'end',
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    marginBlock: 1,
    marginRight: 2,
    phone: { position: 'absolute', top: 0, right: 0, marginRight: 1 },
    paneNarrow: { position: 'absolute', top: 0, right: 0 },
  }),
  quick: css.class({ minWidth: '5rem' }),
  // A table row on a wide screen, Beszel's: the host, its status, then its meters in the same columns on every row; a phone stacks them.
  row: css.class({
    display: 'grid',
    // Under the action too, so the hover reaches the end of the row; the padding keeps the text out of the action's column.
    gridColumn: '1 / -1',
    gridRow: '1',
    gridTemplateColumns: '10px minmax(0, 14rem) minmax(0, 8rem) minmax(0, 1fr)',
    alignItems: 'start',
    columnGap: 1.25,
    rowGap: 0.25,
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '44px',
    paddingBlock: 1,
    paddingLeft: 2,
    $raw: { paddingRight: 'calc(8.75rem + 16px)' },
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
    phone: { $raw: { minHeight: 'var(--notre-size-tap)', paddingRight: '8.75rem' } },
    paneNarrow: { $raw: { minHeight: '44px', paddingRight: '8.75rem' } },
  }),
  name: css.class({ minWidth: 0, fontWeight: 'semibold', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }),
  chevron: css.class(glyph, { flexShrink: 0, color: 'fg-muted', maskImage: chevronIcon }),
  chevronOpen: css.class({ transform: 'rotate(90deg)' }),
  detail: css.class({ color: 'fg-muted', fontSize: 'base', overflowWrap: 'anywhere' }),
  // A closed row stops at two lines: the column is narrow on a wide pane, where the meters take the room.
  detailCut: css.class({ overflow: 'hidden', $raw: { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: '2' } }),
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
  wideOnly: css.class({ phone: { display: 'none' } }),
  summary: css.class({ display: 'none', phone: { display: 'block', gridColumn: '2 / -1', color: 'fg-muted', fontSize: 'base' } }),
  metersStale: css.class({ opacity: 0.5 }),
  meterCell: css.class({ display: 'grid', rowGap: 0.5, minWidth: 0 }),
  history: css.class({ display: 'flex', alignItems: 'flex-end', height: '16px', minWidth: 0, overflow: 'hidden' }),
  sample: css.class({ flex: '1 1 0', minWidth: 0, backgroundColor: 'accent', opacity: 0.7 }),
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
    phone: { height: 'tap', fontSize: 'field' },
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
    phone: { height: 'tap', fontSize: 'field' },
  }),
  // Two columns where both have room, one under the other in a narrow pane and on a phone.
  columns: css.class(columnsLayout),
  // Nothing stands beside it: the first column takes the whole width.
  oneColumn: css.class(columnsLayout, { gridTemplateColumns: 'minmax(0, 1fr)' }),
  phoneOnly: css.class({ display: 'none', phone: { display: 'inline-flex', alignItems: 'center', gap: 1 } }),
  column: css.class({ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }),
  part: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  partHead: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    minHeight: '32px',
    paddingBottom: 0.5,
    color: 'fg-muted',
    fontSize: 'base',
    phone: { minHeight: 'tap' },
  }),
  partTitle: css.class({ color: 'fg', fontWeight: 'medium' }),
  push: css.class(pushed),
  // Ends with an icon button: its picture, not its larger press area, stands on the right edge.
  pushEdge: css.class(pushed, { $raw: { marginRight: '-6px' }, phone: { $raw: { marginRight: '-14px' } } }),
  setting: css.class(settingLine),
  // The whole line opens its editor; the pencil at its end says so.
  settingButton: css.class(settingLine, {
    gridTemplateColumns: '14px 6rem minmax(0, 1fr) 16px',
    paddingInline: 0,
    // The pencil's column is 2 px wider than its picture: on a phone it stands at the row's end, in line with the chevrons.
    phone: { minHeight: 'tap', '& > :last-child': { justifySelf: 'end' } },
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    textAlign: 'left',
    cursor: 'pointer',
    hoverable: { '&:hover': { backgroundColor: 'bg-hover' } },
  }),
  settingItem: css.class({ minWidth: 0, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  settingLabel: css.class({ color: 'fg-muted' }),
  // On a phone the three shares of work stay on one line: 8 px beside each word, still 44 px tall.
  settingValue: css.class({ minWidth: 0, overflowWrap: 'anywhere', phone: { '& button': { paddingInline: 0.75 } } }),
  editor: css.class({ paddingBottom: 1, $raw: { paddingLeft: '22px' } }),
  stack: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  mark: css.class({ flexShrink: 0, $raw: { width: '14px', height: '14px' } }),
  markMuted: css.class({ color: 'fg-muted' }),
  markAccent: css.class({ color: 'accent-ink' }),
  markSuccess: css.class({ color: 'success-ink' }),
  markDanger: css.class({ color: 'danger-ink' }),
  planFoot: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    paddingTop: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  planNote: css.class({ flex: '1 1 12rem', minWidth: 0, color: 'fg-muted', fontSize: 'base' }),
  planChanged: css.class({ paddingBottom: 1, color: 'warning-ink', fontSize: 'base' }),
  planDisk: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, paddingBottom: 1, color: 'fg-muted', fontSize: 'base' }),
  planDiskSaid: css.class({ color: 'warning-ink' }),
  planRest: css.class({ paddingBottom: 1, color: 'fg-muted', fontSize: 'base', overflowWrap: 'anywhere' }),
  reading: css.class({ paddingBottom: 1, fontSize: 'base' }),
  // The manager's own last lines, under the tool that failed.
  problem: css.class(mono, {
    margin: 0,
    paddingBottom: 1,
    color: 'fg-muted',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    $raw: { paddingLeft: '22px' },
  }),
  attention: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, color: 'fg-muted', fontSize: 'base' }),
  toolWarning: css.class({ flexShrink: 0, color: 'warning-ink', $raw: { width: '14px', height: '14px' } }),
  toolList: css.class({ margin: 0, padding: 0, listStyle: 'none', minWidth: 0 }),
  toolItem: css.class({ minWidth: 0, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  toolLine: css.class(toolLine),
  // Nothing to press: a plan's line is as tall as its words, close to the how under it.
  planLine: css.class(toolLine, { phone: { ...toolLine.phone, minHeight: 'auto', paddingTop: 1 } }),
  // A step's state is one short word: it stays at the line's end on a phone too.
  stepLine: css.class(toolLine, { phone: { ...toolLine.phone, ...stepAreas }, paneNarrow: { ...toolLine.paneNarrow, ...stepAreas } }),
  toolMark: css.class({ gridArea: 'mark' }),
  toolName: css.class({ gridArea: 'name', fontWeight: 'medium' }),
  fineName: css.class({ gridArea: 'name' }),
  toolVersion: css.class({ gridArea: 'version', minWidth: 0, overflowWrap: 'anywhere' }),
  toolNeed: css.class({ gridArea: 'need', color: 'fg-muted' }),
  // Without a colour: the shimmer paints it.
  toolNeedPlain: css.class({ gridArea: 'need' }),
  toolFold: css.class({ gridArea: 'fold' }),
  toolMuted: css.class({ color: 'fg-muted' }),
  fineLine: css.class(toolLine, {
    gridTemplateColumns: '14px minmax(0, 1fr) 14px',
    gridTemplateAreas: '"mark name fold"',
    color: 'fg-muted',
    phone: { gridTemplateColumns: '14px minmax(0, 1fr) 14px', gridTemplateAreas: '"mark name fold"', minHeight: 'tap' },
    paneNarrow: { gridTemplateColumns: '14px minmax(0, 1fr) 14px', gridTemplateAreas: '"mark name fold"' },
  }),
  // The step under a pressed line starts where the tool's name does.
  toolStep: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, overflowWrap: 'anywhere', fontSize: 'base', color: 'fg-muted' }),
  toolStepUnder: css.class({ paddingBottom: 1, $raw: { paddingLeft: '22px' } }),
  forget: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
  }),
  forgetText: css.class({ flex: '1 1 240px', color: 'fg', fontSize: 'base', overflowWrap: 'anywhere' }),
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
    overflowWrap: 'anywhere',
    userSelect: 'all',
    // One line is as tall as the 44 px copy button beside it.
    phone: { paddingBlock: 1.5 },
    touch: { paddingBlock: 1.5 },
  }),
  // Whole on its line while it fits one; a longer word still breaks.
  codeWord: css.class({ display: 'inline-block', maxWidth: '100%' }),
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
    phone: { top: 0, right: 0, width: 'tap', height: 'tap' },
    touch: { top: 0, right: 0, width: 'tap', height: 'tap' },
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
  history: [],
  local: null,
  tools: {},
  here: null,
  plan: null,
  menu: null,
  editing: null,
  toolsAsked: null,
  toolOpen: null,
  fineOpen: false,
  hover: hoverIntent.idle,
  canHover: false,
}

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
/** A time field has no 24:00: midnight as an end is 00:00, which the hours read as the next day. */
const hoursDraftOf = (host: FleetHost | undefined) => {
  const allowed = host?.hours?.allowed
  return { from: allowed?.from ?? '', to: allowed === undefined ? '' : allowed.to === '24:00' ? '00:00' : allowed.to }
}

/** What an opened row starts from: its own values in the editors, and nothing of the row opened before. */
const rowFields = (host: FleetHost | undefined) => ({
  draft: host?.note ?? '',
  nameDraft: host?.name ?? '',
  hoursDraft: () => hoursDraftOf(host),
  forget: null,
  // A plan for every machine stands above the list and outlives the row.
  plan: (shown: HostsModel['plan']) => (shown?.host === null ? shown : null),
  menu: null,
  editing: null,
  toolOpen: null,
  fineOpen: false,
  hover: hoverIntent.closed(),
})

const menuId = (host: string, kind: 'pause' | 'more') => `fleet-${kind}-${host}`

const setHost = (input: HostSetInput) => SetHost.make({ input })

/** Whether the pointer can rest on something: a finger's press must not leave a hover card open. */
const hoverCapable = Stream.callback<typeof HostsMessage.Type>(queue =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const media = globalThis.matchMedia?.('(hover: hover) and (pointer: fine)')
        if (media === undefined) return () => {}
        const emit = () => Queue.offerUnsafe(queue, HostsMessage.HoverCapable({ yes: media.matches }))
        emit()
        media.addEventListener('change', emit)
        return () => media.removeEventListener('change', emit)
      }),
      unsubscribe => Effect.sync(unsubscribe),
    )

    return yield* Effect.never
  }),
)

type HostsMsg = typeof HostsMessage.Type

const HostsPanelDef = Html.component({ name: 'FleetHostsPanel', model: HostsModel, message: HostsMessage, events: IslandEvents })

export const HostsPanelNoDeps = HostsPanelDef.make({
  init: $ => $.set(started).run(LoadHosts.make({ delayMillis: 0 })),
  update: {
    Seen: ($, seen) => {
      const ids = [...new Set(seen.hosts.flatMap(host => host.threads))].filter(id => !(id in $.model.titles))
      // An empty fleet offers the machines that could join right away, not only behind Add a machine.
      const ask = seen.hosts.length === 0 && !$.model.candidatesAsked
      const read = $.evolve({
        tools: tools => (seen.tools === undefined ? tools : toolsByHost(seen.tools)),
        here: here => seen.here ?? here,
        hosts: seen.hosts,
        now: seen.now,
        error: null,
        candidatesAsked: $.model.candidatesAsked || ask,
      })
      const workers = seen.hosts.filter(host => host.connected).map(host => host.id)
      const polling = read.run(LoadHosts.make({ delayMillis: pollMillis }))
      const polled = seen.hosts.length === 0 ? polling : polling.run(LoadReadings.make({ workers }))
      const next = ask ? polled.run(LoadCandidates.make()) : polled
      return ids.length === 0 ? next : next.run(LoadTitles.make({ ids }))
    },
    Titled: ($, titled) => $.evolve({ titles: titles => ({ ...titles, ...titled.titles }) }),
    Read: ($, read) =>
      $.evolve({
        history: history => {
          const hosts = Object.fromEntries(($.model.hosts ?? []).map(host => [host.id, sampleOf(read.readings[host.id] ?? null, slotsOf(host))] as const))
          const point = { at: read.at, hosts: { ...hosts, [localId]: sampleOf(read.local, localSlots) } }
          return [...history.filter(old => read.at - old.at < historyPoints * pollMillis), point].slice(-historyPoints)
        },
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
      const opens = $.model.open !== toggled.host
      const next = $.evolve({ ...rowFields(host), open: opens ? toggled.host : null })
      if (!opens) return next
      if (toggled.host === localId) return $.model.here === null ? next : next.run(CheckTools.make({ host: null, check: 'stale' }))
      // A server that says nothing about tools is not asked again; a machine that is away has nobody to answer.
      return host?.connected === true && toggled.host in $.model.tools ? next.run(CheckTools.make({ host: toggled.host, check: 'stale' })) : next
    },
    ToolsAsked: ($, asked) => $.evolve({ toolsAsked: asked.host }).run(CheckTools.make({ host: asked.host, check: 'now' })),
    ToolsSeen: ($, seen) =>
      $.evolve({
        tools: tools => ({ ...tools, ...toolsByHost(seen.reports) }),
        here: here => seen.here ?? here,
        toolsAsked: asked => (asked === seen.asked ? null : asked),
        now: seen.now,
      }),
    ToolsFailed: ($, failure) => $.evolve({ toolsAsked: null, error: failure.message }),
    TextCopyAsked: ($, { key, text }) => $.run(CopyCommand.make({ text, host: key })),
    PlanAsked: ($, { host }) =>
      $.evolve({ plan: () => ({ host, answer: null, starting: false, changed: false }), error: null }).run(PlanUpdate.make({ host, approve: null })),
    Planned: ($, { host, approved, plan }) => {
      const shown = $.model.plan
      // Closed meanwhile, or another machine's plan is on screen: what it started still shows with the next read.
      if (shown === null || shown.host !== host) return approved ? $.run(LoadHosts.make({ delayMillis: 0 })) : $
      if (approved && plan.started) return $.evolve({ plan: null }).run(LoadHosts.make({ delayMillis: 0 }))
      return $.evolve({ plan: () => ({ host, answer: plan, starting: false, changed: approved }) })
    },
    // A plan already read stays on screen: only its start failed.
    PlanFailed: ($, { message }) =>
      $.evolve({ plan: shown => (shown === null || shown.answer === null ? null : { ...shown, starting: false }), error: message }),
    PlanApproved: $ => {
      const shown = $.model.plan
      if (shown === null || shown.answer === null || shown.starting) return $
      return $.evolve({ plan: () => ({ ...shown, starting: true }) }).run(PlanUpdate.make({ host: shown.host, approve: shown.answer.planId }))
    },
    PlanClosed: $ => $.evolve({ plan: null }),
    UpdateEnded: ($, { hosts }) => $.run(EndUpdate.make({ hosts })),
    MenuToggled: ($, { menu }) => $.evolve({ menu: () => menu }),
    MenuPicked: ($, { host: id, value }) => {
      const pausing = $.model.menu?.kind === 'pause'
      const next = $.evolve({ menu: null })
      if (pausing) return next.run(setHost({ host: id, pauseMinutes: Number(value) }))
      if (value === 'pause') return next.run(setHost({ host: id, pauseMinutes: 0 }))
      if (value === 'copy-id') return next.run(CopyCommand.make({ text: id, host: idCopyKey(id) }))
      const fields = { ...rowFields($.model.hosts?.find(host => host.id === id)), menu: null, open: id }
      if (value === 'rename') return $.evolve({ ...fields, editing: 'name' as const })
      return value === 'forget' ? $.evolve(fields).run(ForgetHost.make({ host: id, confirm: false })) : next
    },
    EditToggled: ($, { editor }) => {
      const host = $.model.hosts?.find(candidate => candidate.id === $.model.open)
      // What was typed and not saved goes with the editor.
      const { draft, nameDraft, hoursDraft } = rowFields(host)
      return $.evolve({ editing: open => (open === editor ? null : editor), draft, nameDraft, hoursDraft })
    },
    // The unfolded step replaces the card: the same words never stand twice.
    ToolToggled: ($, { tool }) => $.evolve({ toolOpen: open => (open === tool ? null : tool), hover: hoverIntent.closed() }),
    FineToggled: $ => $.evolve({ fineOpen: open => !open }),
    HoverCapable: ($, { yes }) => $.evolve({ canHover: yes }),
    ToolPointed: ($, { tool }) => ($.model.canHover ? $.evolve({ hover: hoverIntent.pointed($.model.hover, tool) }) : $),
    ToolRested: ($, { tool }) => $.evolve({ hover: hoverIntent.rested($.model.hover, tool) }),
    ToolLeft: ($, { tool, at }) => $.evolve({ hover: hoverIntent.left($.model.hover, tool, at) }),
    ToolCardClosed: $ => $.evolve({ hover: hoverIntent.closed() }),
    Drafted: ($, drafted) => $.evolve({ draft: drafted.text }),
    NameDrafted: ($, drafted) => $.evolve({ nameDraft: drafted.text }),
    NameSaved: ($, saved) => $.evolve({ editing: null }).run(setHost({ host: saved.host, name: $.model.nameDraft.trim() })),
    ForgetPreviewed: ($, previewed) => $.evolve({ forget: { host: previewed.host, summary: previewed.summary }, error: null }),
    ForgetConfirmed: ($, confirmed) => $.evolve({ forget: null, open: null }).run(ForgetHost.make({ host: confirmed.host, confirm: true })),
    ForgetCancelled: $ => $.evolve({ forget: null }),
    Weighted: ($, weighted) => $.run(setHost({ host: weighted.host, weight: weighted.weight })),
    Resumed: ($, resumed) => $.run(setHost({ host: resumed.host, resume: true })),
    NoteSaved: ($, saved) => $.evolve({ editing: null }).run(setHost({ host: saved.host, note: $.model.draft.trim() })),
    HoursDrafted: ($, drafted) => $.evolve({ hoursDraft: draft => ({ ...draft, [drafted.end]: drafted.time }) }),
    HoursSaved: ($, saved) => {
      const set = $.model.hosts?.find(host => host.id === saved.host)?.hours?.allowed
      const { from, to } = $.model.hoursDraft
      return $.evolve({ editing: null }).run(
        setHost({ host: saved.host, hours: { days: set?.days ?? HostHours.days, from, to, timeZone: set?.timeZone ?? browserZone() } }),
      )
    },
    ThreadsPicked: ($, picked) => $.run(setHost({ host: picked.host, takesThreads: picked.takesThreads })),
    HoursLifted: ($, lifted) => $.evolve({ editing: null, hoursDraft: () => ({ from: '', to: '' }) }).run(setHost({ host: lifted.host, hours: null })),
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
  subscriptions: ({ model }) => [
    Subscription.make('hover-capable', hoverCapable),
    ...hoverIntent.subscriptions({
      key: 'fleet-tool',
      state: model.hover,
      card: '[data-fleet-tool-card]',
      rested: tool => HostsMessage.ToolRested({ tool }),
      closed: () => HostsMessage.ToolCardClosed(),
      off: { item: tool => `[data-fleet-tool="${CSS.escape(tool)}"]`, left: tool => HostsMessage.ToolLeft({ tool, at: null }) },
    }),
  ],
  view: (h, model: HostsModel) => {
    const here = model.here?.name ?? model.local?.host.name ?? 'this server'
    const nameOf = (host: FleetHost) => (host.name === '' ? host.id : host.name)
    const iconOf = (mask: string, tone = styles.markMuted) => h.span.attr('aria-hidden', 'true').class(`${mask} ${styles.mark} ${tone}`)

    /** One part of the opened machine: its name, what belongs beside it, then its lines. */
    const part = (input: {
      readonly title: string
      readonly beside?: ReadonlyArray<View.Content<HostsMsg>>
      readonly lines: ReadonlyArray<View.Content<HostsMsg>>
    }) =>
      h.section
        .attr('aria-label', input.title)
        .class(styles.part)
        .children(h.div.class(styles.partHead).children(h.span.class(styles.partTitle).children(input.title), ...(input.beside ?? [])), ...input.lines)

    /** A setting or a fact: icon, name, value. `edit` makes the whole line open its editor. */
    const settingRow = (input: { readonly mask: string; readonly label: string; readonly value: View.Content<HostsMsg> }) =>
      h.div
        .class(styles.settingItem)
        .children(
          h.div
            .class(styles.setting)
            .children(iconOf(input.mask), h.span.class(styles.settingLabel).children(input.label), h.span.class(styles.settingValue).children(input.value)),
        )

    const editable = (input: {
      readonly mask: string
      readonly label: string
      readonly value: View.Content<HostsMsg>
      readonly editor: 'hours' | 'note'
      readonly body: () => View.Content<HostsMsg>
    }) => {
      const open = model.editing === input.editor
      return h.div.class(styles.settingItem).children(
        h.button
          .attr('type', 'button')
          .attr('data-fleet-edit', input.editor)
          .attr('aria-expanded', open ? 'true' : 'false')
          .on('click', HostsMessage.EditToggled({ editor: input.editor }))
          .class(styles.settingButton)
          .children(
            iconOf(input.mask),
            h.span.class(styles.settingLabel).children(input.label),
            h.span.class(styles.settingValue).children(input.value),
            iconOf(iconMasks.pencil),
          ),
        ...(open ? [h.div.class(styles.editor).children(input.body())] : []),
      )
    }

    const hoursEditor = (host: FleetHost) => {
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
        time('from', 'Work from'),
        h.span.class(styles.meta).children('to'),
        time('to', 'Work until'),
        h.button
          .attr('type', 'button')
          .attr('data-fleet-hours-save', host.id)
          .disabled(from === '' || to === '' || (from === set.from && to === set.to))
          .on('click', HostsMessage.HoursSaved({ host: host.id }))
          .class(buttonClasses.secondarySm)
          .children('Save'),
        ...(host.hours === null
          ? []
          : [
              h.button
                .attr('type', 'button')
                .attr('data-fleet-hours-lift', host.id)
                .on('click', HostsMessage.HoursLifted({ host: host.id }))
                .class(buttonClasses.ghostSm)
                .children('Any time'),
            ]),
      )
    }

    const noteEditor = (host: FleetHost) =>
      h.div.class(styles.field).children(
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
          .class(buttonClasses.secondarySm)
          .children('Save'),
      )

    const hoursWords = (host: FleetHost) => {
      const allowed = host.hours?.allowed
      return allowed === undefined
        ? h.span.children('Any time')
        : h.span.class(styles.stack).children(
            h.span.attr('data-fleet-hours-line', '').children(`${allowed.from}–${allowed.to}`),
            h.span
              .attr('data-fleet-hours-note', '')
              .class(styles.meta)
              .children(`${HostHours.dayWords(allowed)}, ${allowed.timeZone} time`),
          )
    }

    const settingsPart = (host: FleetHost) =>
      part({
        title: 'Settings',
        lines: [
          settingRow({
            mask: iconMasks.gauge,
            label: 'Share of work',
            value: PanelParts.segmented(h, {
              label: `Share of work of ${host.id}`,
              value: String(host.weight),
              options: weights.map(({ weight, label }) => ({ value: String(weight), label })),
              marker: 'data-fleet-weight',
              choice: true,
              onPick: picked =>
                HostsMessage.Weighted({ host: host.id, weight: weights.find(({ weight }) => String(weight) === picked)?.weight ?? host.weight }),
            }),
          }),
          editable({ mask: iconMasks.clock, label: 'Hours', value: hoursWords(host), editor: 'hours', body: () => hoursEditor(host) }),
          settingRow({
            mask: iconMasks.chat,
            label: 'Threads',
            value: PanelParts.segmented(h, {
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
          }),
          editable({
            mask: iconMasks.file,
            label: 'Note',
            value: host.note === '' ? h.span.class(styles.meta).children('None') : h.span.attr('data-fleet-note', '').children(host.note),
            editor: 'note',
            body: () => noteEditor(host),
          }),
          // Nobody there hears a change now: it is kept by this server, and holds from the moment the machine is back.
          ...(host.connected ? [] : [h.span.attr('data-fleet-settings-kept', '').class(styles.meta).children('Changes are kept here until it is back.')]),
        ],
      })

    const machinePart = (facts: ReadonlyArray<{ readonly mask: string; readonly label: string; readonly text: string }>) => {
      const known = facts.filter(fact => fact.text !== '')
      return known.length === 0
        ? []
        : [
            part({
              title: 'Machine',
              lines: known.map(fact =>
                settingRow({ mask: fact.mask, label: fact.label, value: h.span.attr('data-fleet-fact', fact.label).children(fact.text) }),
              ),
            }),
          ]
    }

    /** What it does now; nothing at all while it does nothing. */
    const nowPart = (host: FleetHost) => {
      const line = (mark: string, name: string, words: string, end = '') =>
        h.div
          .attr('data-fleet-now', name)
          .class(styles.toolLine)
          .children(
            iconOf(`${mark} ${styles.toolMark}`, styles.markAccent),
            h.span.class(styles.toolName).children(name),
            h.span.class(styles.toolVersion).children(words),
            ...(end === '' ? [] : [h.span.class(styles.toolNeed).children(end)]),
          )
      const lines = [
        ...host.threads.map(id => line(iconMasks.chat, 'Thread', model.titles[id] || id.slice(0, 8))),
        ...host.landing.map(gate => line(iconMasks.merge, 'Landing', `lane ${gate.lane}`)),
        ...(host.usedOverSsh === null ? [] : [line(iconMasks.terminal, 'Over ssh', SshUses.words(host.usedOverSsh), ago(host.usedOverSsh.at, model.now))]),
      ]
      // The update holds a slot itself, and its own part says so.
      const outstanding = host.outstanding - (model.tools[host.id]?.update?.state === 'running' ? 1 : 0)
      if (lines.length === 0 && outstanding <= 0) return []
      const slots = host.connected && host.slots > 0 ? [h.span.attr('data-fleet-slots', '').children(`${host.outstanding} of ${host.slots} slots`)] : []
      return [part({ title: 'Now', beside: slots, lines })]
    }

    const diskHint = (host: string) => `Run on ${here} and look for idle run folders on ${host}.`

    /** A tool's one next step: in the hover card, or under its pressed line. */
    const toolStep = (host: string, tool: HostTool) =>
      h.div
        .attr('data-fleet-tool-step', tool.tool)
        .class(styles.toolStep)
        .children(
          ...[tool.finding === 'unknown' ? tool.sentence : effectOf(tool), isLowDisk(tool) ? diskHint(host) : (tool.next ?? '')]
            .filter(Boolean)
            .map(text => h.span.children(text)),
          ...(tool.command === null
            ? []
            : [
                commandBox({
                  command: tool.command,
                  copied: model.copiedHost === toolCopyKey({ host, tool: tool.tool }),
                  mark: 'data-fleet-tool-copy',
                  asked: HostsMessage.TextCopyAsked({ key: toolCopyKey({ host, tool: tool.tool }), text: tool.command }),
                }),
              ]),
        )

    const toolCells = (tool: HostTool) => {
      const need = needOf(tool, here)
      return [
        h.span.class(styles.toolName).children(toolName(tool)),
        h.span.class(tool.version === null ? `${styles.toolVersion} ${styles.toolMuted}` : styles.toolVersion).children(versionOf(tool)),
        ...(need === '' ? [] : [h.span.attr('data-fleet-tool-need', '').class(styles.toolNeed).children(need)]),
      ]
    }
    const fold = (open: boolean) => h.span.attr('aria-hidden', 'true').class(`${styles.toolFold} ${styles.chevron}${open ? ` ${styles.chevronOpen}` : ''}`)

    const toolItem = (tool: HostTool) => h.li.key(tool.tool).attr('data-fleet-tool', tool.tool).attr('data-finding', tool.finding).class(styles.toolItem)

    /** A tool that needs a person, or that was not read: its line opens its next step. */
    const openTool = (host: string, tool: HostTool) => {
      const open = model.toolOpen === tool.tool
      return toolItem(tool).children(
        h.button
          .attr('type', 'button')
          .attr('id', `fleet-tool-${tool.tool}`)
          .attr('aria-expanded', open ? 'true' : 'false')
          .on('mouseenter', HostsMessage.ToolPointed({ tool: tool.tool }))
          .on('mouseleave', payload => HostsMessage.ToolLeft({ tool: tool.tool, at: hoverIntent.at(payload) }))
          .on('click', HostsMessage.ToolToggled({ tool: tool.tool }))
          .class(styles.toolLine)
          .children(
            ...(tool.severity === 'none'
              ? []
              : [
                  h.span.attr('role', 'img').attr('aria-label', 'Needs attention').class(`${styles.toolMark} ${iconMasks.triangleAlert} ${styles.toolWarning}`),
                ]),
            ...toolCells(tool),
            fold(open),
          ),
        ...(open ? [h.div.class(styles.toolStepUnder).children(toolStep(host, tool))] : []),
      )
    }

    const current = (report: HostToolsReport) => report.tools.length > 0 && report.tools.every(tool => isFine(tool) && !tool.updates)

    const toolList = (report: HostToolsReport, now: boolean) => {
      const fine = report.tools.filter(isFine)
      const listed = [...problemsOf(report), ...report.tools.filter(tool => tool.finding === 'unknown')]
      return h.ul
        .attr('aria-label', `Tools of ${report.host}`)
        .class(styles.toolList)
        .children(
          ...listed.map(tool => openTool(report.host, tool)),
          ...(fine.length === 0
            ? []
            : [
                h.li
                  .key('fine')
                  .class(styles.toolItem)
                  .children(
                    h.button
                      .attr('type', 'button')
                      .attr('data-fleet-tools-fine', String(fine.length))
                      .attr('aria-expanded', model.fineOpen ? 'true' : 'false')
                      .on('click', HostsMessage.FineToggled())
                      .class(styles.fineLine)
                      .children(
                        ...(listed.length === 0 ? [iconOf(`${iconMasks.check} ${styles.toolMark}`, now ? styles.markSuccess : styles.markMuted)] : []),
                        h.span.class(styles.fineName).children(now && current(report) ? 'Tools: all up to date' : fineWords(fine, listed.length > 0, now)),
                        fold(model.fineOpen),
                      ),
                  ),
              ]),
          ...(model.fineOpen ? fine.map(tool => toolItem(tool).children(h.div.class(styles.toolLine).children(...toolCells(tool)))) : []),
        )
    }

    /** The rested line's next step beside it; a line whose step is unfolded under it has no card. */
    const toolCard = (report: HostToolsReport) => {
      const tool = report.tools.find(each => each.tool === model.hover.open)
      const PreviewCard = hoverIntent.previewCard()
      if (tool === undefined || model.toolOpen === tool.tool || PreviewCard === undefined) return []
      return [
        PreviewCard(h, {
          key: 'fleet-tool-card',
          props: {
            open: true,
            triggerId: `fleet-tool-${tool.tool}`,
            anchor: `fleet-tool-${tool.tool}`,
            side: 'inline-end',
            align: 'start',
            sideOffset: 8,
            collisionPadding: 8,
            positionMethod: 'fixed',
          },
          onEmit: {
            RequestedOpen: () => undefined,
            RequestedClose: ({ reason }) => (hoverIntent.owns(reason) ? undefined : HostsMessage.ToolCardClosed()),
            Settled: () => undefined,
          },
          view: card =>
            h.div.children(
              card.portal(h.div)?.children(
                card.positioner(h.div.class(hoverCard.positioner)).children(
                  card
                    .popup(h.div.class(hoverCard.popup))
                    .attr('data-fleet-tool-card', tool.tool)
                    .on('mouseenter', HostsMessage.ToolPointed({ tool: tool.tool }))
                    .on('mouseleave', payload => HostsMessage.ToolLeft({ tool: tool.tool, at: hoverIntent.at(payload) }))
                    .children(toolStep(report.host, tool)),
                ),
              ),
            ),
        }),
      ]
    }

    /** What NOTREcode would run for one tool, by which rule, and whether it can go back. */
    const planStep = (step: ToolPlanStep) =>
      h.li
        .key(step.tool)
        .attr('data-fleet-plan-step', step.tool)
        .attr('data-by', step.by)
        .class(styles.toolItem)
        .children(
          h.div
            .class(styles.planLine)
            .children(
              h.span.class(styles.toolName).children(step.tool),
              h.span.class(styles.toolVersion).children(UpdateWords.change(step.from, step.to)),
              ...(step.by === 'person' ? [h.span.class(styles.toolNeed).children('you do this one')] : []),
            ),
          h.div.class(`${styles.toolStep} ${styles.toolStepUnder}`).children(
            h.span.children(step.by === 'notrecode' ? UpdateWords.howOf(step) : step.note),
            ...(step.by === 'notrecode' || step.command === null
              ? []
              : [
                  commandBox({
                    command: step.command,
                    copied: model.copiedHost === `plan ${step.tool} ${step.command}`,
                    mark: 'data-fleet-plan-copy',
                    asked: HostsMessage.TextCopyAsked({ key: `plan ${step.tool} ${step.command}`, text: step.command }),
                  }),
                ]),
          ),
        )

    const planSteps = (plan: HostToolsPlan) =>
      h.ul
        .attr('aria-label', `Update plan of ${plan.name}`)
        .class(styles.toolList)
        .children(...[...UpdateWords.runnable(plan), ...UpdateWords.byPerson(plan)].map(planStep))

    /** The confirm under a plan: it names how much one press does, and says when it would wait. */
    const planFoot = (shown: typeof PlanShown.Type, words: string) => {
      const plans = shown.answer?.machines ?? []
      const count = UpdateWords.counted(plans, shown.host === null)
      const risky = count.plans.some(plan => model.tools[plan.host]?.tools.some(isLowDisk) === true)
      return h.div.class(styles.planFoot).children(
        ...(count.tools === 0
          ? []
          : [
              h.button
                .attr('type', 'button')
                .attr('data-fleet-plan-approve', '')
                .disabled(shown.starting)
                .on('click', HostsMessage.PlanApproved())
                .class(buttonClasses.primarySm)
                .children(
                  shown.starting
                    ? 'Starting…'
                    : `Update ${UpdateWords.plural(count.tools, 'tool')}${shown.host === null ? ` on ${UpdateWords.plural(count.machines, 'machine')}` : ''}${risky ? ' anyway' : ''}`,
                ),
            ]),
        h.button
          .attr('type', 'button')
          .attr('data-fleet-plan-close', '')
          .on('click', HostsMessage.PlanClosed())
          .class(buttonClasses.ghostSm)
          .children(count.tools === 0 ? 'Close' : 'Cancel'),
        ...(words === '' ? [] : [h.span.attr('data-fleet-plan-note', '').class(styles.planNote).children(words)]),
      )
    }

    const planChanged = (shown: typeof PlanShown.Type) =>
      shown.changed
        ? [
            h.span
              .attr('role', 'status')
              .attr('data-fleet-plan-changed', '')
              .class(styles.planChanged)
              .children('Something changed since you looked, so nothing was started. This is the new plan.'),
          ]
        : []

    /** The update itself has room, or the plan is blocked; what the machine cannot do afterwards is said before the press. */
    const planDisk = (report: HostToolsReport | undefined) => {
      const disk = report?.tools.find(isLowDisk)
      if (report === undefined || disk === undefined) return []
      const key = `plan ${toolCopyKey({ host: report.host, tool: disk.tool })}`
      return [
        h.div
          .attr('data-fleet-plan-disk', '')
          .class(styles.planDisk)
          .children(
            h.span.class(styles.planDiskSaid).children(`Its disk is low: ${versionOf(disk)}, ${needOf(disk, '')}. An update that builds a tool can fill it.`),
            ...(disk.command === null
              ? []
              : [
                  h.span.children(diskHint(report.host)),
                  commandBox({
                    command: disk.command,
                    copied: model.copiedHost === key,
                    mark: 'data-fleet-plan-disk-copy',
                    asked: HostsMessage.TextCopyAsked({ key, text: disk.command }),
                  }),
                ]),
          ),
      ]
    }

    const planReading = () =>
      h.span.attr('role', 'status').attr('data-fleet-plan-reading', '').class(`${styles.reading} ${textShimmer}`).children('Reading what can be updated…')

    const planPart = (shown: typeof PlanShown.Type, report: HostToolsReport) => {
      const plan = shown.answer?.machines[0]
      const stays = report.tools.filter(isFine).length
      const note =
        plan === undefined
          ? ''
          : (plan.blocked ?? (plan.busy === null ? '' : `It waits for its turn: ${plan.busy.charAt(0).toLowerCase()}${plan.busy.slice(1)}`))
      return h.section
        .attr('aria-label', 'Update tools')
        .attr('data-fleet-plan', report.host)
        .class(styles.part)
        .children(
          h.div.class(styles.partHead).children(h.span.class(styles.partTitle).children('Update tools')),
          ...planChanged(shown),
          ...(plan === undefined
            ? [planReading(), planFoot(shown, '')]
            : [
                ...(UpdateWords.runnable(plan).length === 0 ? [] : planDisk(report)),
                planSteps(plan),
                ...(stays === 0 ? [] : [h.span.class(styles.planRest).children(`${stays} more ${stays === 1 ? 'stays as it is' : 'stay as they are'}.`)]),
                planFoot(shown, note),
              ]),
        )
    }

    const stepMarks = {
      waiting: [iconMasks.clock, styles.markMuted],
      running: [iconMasks.refresh, styles.markAccent],
      done: [iconMasks.check, styles.markSuccess],
      failed: [iconMasks.close, styles.markDanger],
      unknown: [iconMasks.refresh, styles.markMuted],
      'not-run': [iconMasks.compact, styles.markMuted],
    } as const satisfies Readonly<Record<ToolUpdateStep['state'], readonly [string, string]>>

    const updateMarks = {
      waiting: stepMarks.waiting,
      running: stepMarks.running,
      done: stepMarks.done,
      failed: [iconMasks.triangleAlert, styles.toolWarning],
      stopped: stepMarks['not-run'],
      skipped: stepMarks['not-run'],
    } as const satisfies Readonly<Record<HostToolsUpdate['state'], readonly [string, string]>>

    const updateStep = (host: string, step: ToolUpdateStep) => {
      const [mark, tone] = stepMarks[step.state]
      const key = `undo ${toolCopyKey({ host, tool: step.tool })}`
      const undo = step.state === 'done' && step.undo !== null && step.from !== null ? step.undo : null
      return h.li
        .key(step.tool)
        .attr('data-fleet-update-step', step.tool)
        .attr('data-state', step.state)
        .class(styles.toolItem)
        .children(
          h.div
            .class(styles.stepLine)
            .children(
              iconOf(`${mark} ${styles.toolMark}`, tone),
              h.span.class(styles.toolName).children(step.tool),
              h.span.class(styles.toolVersion).children(UpdateWords.stepVersions(step)),
              h.span.class(step.state === 'running' ? `${styles.toolNeedPlain} ${textShimmer}` : styles.toolNeed).children(UpdateWords.stepWords[step.state]),
            ),
          ...(step.problem === null ? [] : [h.pre.attr('data-fleet-update-problem', step.tool).class(styles.problem).children(step.problem)]),
          ...(undo === null
            ? []
            : [
                h.div.class(`${styles.toolStep} ${styles.toolStepUnder}`).children(
                  h.span.children(`Puts ${step.from} back:`),
                  commandBox({
                    command: undo,
                    copied: model.copiedHost === key,
                    mark: 'data-fleet-undo-copy',
                    asked: HostsMessage.TextCopyAsked({ key, text: undo }),
                  }),
                ),
              ]),
        )
    }

    const dismiss = (hosts: ReadonlyArray<string>) =>
      h.button
        .attr('type', 'button')
        .attr('data-fleet-update-dismiss', '')
        .attr('aria-label', 'Dismiss')
        .attr('data-tip', 'Dismiss')
        .on('click', HostsMessage.UpdateEnded({ hosts }))
        .class(`${buttonClasses.iconSm} ${phoneTargets}`)
        .children(h.span.attr('aria-hidden', 'true').class(iconMasks.close))

    /** An approved update: what it waits for, each tool as it goes, and what came of it until a person dismisses it. */
    const updatePart = (host: FleetHost, update: HostToolsUpdate) => {
      const live = UpdateWords.isLive(update)
      const reason = UpdateWords.reasonOf(update)
      const end = (words: string) =>
        h.button
          .attr('type', 'button')
          .attr('data-fleet-update-stop', host.id)
          .on('click', HostsMessage.UpdateEnded({ hosts: [host.id] }))
          .class(buttonClasses.secondarySm)
          .children(words)
      const again = h.button
        .attr('type', 'button')
        .attr('data-fleet-update-again', host.id)
        .on('click', HostsMessage.PlanAsked({ host: host.id }))
        .class(buttonClasses.secondarySm)
        .children('Retry…')
      const actions = () => {
        if (update.state === 'waiting') return update.stopping ? [] : [end('Cancel')]
        // On its last tool there is nothing left to stop.
        if (live) return update.stopping || !update.steps.some(step => step.state === 'waiting') ? [] : [end('Stop after this one')]
        return [...(update.state === 'done' || !host.connected ? [] : [again]), dismiss([host.id])]
      }
      return h.section
        .attr('aria-label', 'Update of its tools')
        .attr('data-fleet-update', update.state)
        .class(styles.part)
        .children(
          h.div
            .class(styles.partHead)
            .children(
              h.span.attr('role', 'status').class(styles.partTitle).children(UpdateWords.titleOf(update)),
              h.span.class(live ? styles.push : styles.pushEdge).children(...actions()),
            ),
          ...(reason === '' && !live
            ? []
            : [
                h.span
                  .attr('data-fleet-update-reason', '')
                  .class(styles.planRest)
                  .children([reason, live ? 'It takes no new work until the update is done.' : ''].filter(Boolean).join(' ')),
              ]),
          h.ul
            .attr('aria-label', `Update of ${nameOf(host)}`)
            .class(styles.toolList)
            .children(...update.steps.map(step => updateStep(host.id, step))),
        )
    }

    /** What this machine has of what fleet work needs. Its update takes the list's place from the plan to the last tool. */
    const toolsPart = (report: HostToolsReport, host: FleetHost | null) => {
      const checking = report.checking || model.toolsAsked === report.host
      const checked = report.checkedAt === null ? 'Not checked yet' : `Checked ${ago(report.checkedAt, model.now)}`
      const check = report.checkedAt === null ? 'Check now' : 'Check again'
      const connected = host?.connected === true
      // An offline machine already says so above; only the reading's age belongs here.
      const waiting = report.waiting === null || (report.waiting.cause === 'offline' && report.tools.length > 0) ? null : report.waiting
      return h.section
        .attr('aria-label', `Tools of ${report.host}`)
        .attr('data-fleet-tools', report.host)
        .class(styles.part)
        .children(
          ...(current(report) && (connected || host === null) && !checking && waiting === null && !model.fineOpen
            ? []
            : [
                h.div.class(styles.partHead).children(
                  h.span.class(styles.partTitle).children('Tools'),
                  h.span
                    .attr('data-fleet-tools-age', '')
                    .attr('role', 'status')
                    .children(checking ? `${checked} · checking now…` : checked),
                  ...(connected
                    ? [
                        h.button
                          .attr('type', 'button')
                          .attr('data-fleet-tools-check', report.host)
                          .attr('aria-label', check)
                          .attr('data-tip', check)
                          .disabled(checking)
                          .on('click', HostsMessage.ToolsAsked({ host: report.host }))
                          .class(`${buttonClasses.iconSm} ${phoneTargets}`)
                          .children(h.span.attr('aria-hidden', 'true').class(iconMasks.refresh)),
                      ]
                    : []),
                  // An update that did not end well offers the same plan itself.
                  ...(connected && report.tools.some(tool => tool.updates) && (report.update === undefined || report.update.state === 'done')
                    ? [
                        h.span.class(styles.push).children(
                          h.button
                            .attr('type', 'button')
                            .attr('data-fleet-update-ask', report.host)
                            .on('click', HostsMessage.PlanAsked({ host: report.host }))
                            .class(buttonClasses.secondarySm)
                            .children('Update all…'),
                        ),
                      ]
                    : []),
                ),
              ]),
          ...(waiting === null
            ? []
            : [
                h.div
                  .attr('data-fleet-tools-waiting', waiting.cause)
                  .class(styles.absence)
                  .children(
                    h.span.class(styles.meta).children([waiting.sentence, waiting.next].filter(Boolean).join(' ')),
                    ...(waiting.command === null ? [] : [h.code.class(styles.usageCode).children(waiting.command)]),
                  ),
              ]),
          ...(report.tools.length === 0 ? [] : [toolList(report, host === null || connected)]),
          ...toolCard(report),
        )
    }

    const toolsSide = (host: FleetHost, report: HostToolsReport | undefined) => {
      if (report === undefined) return []
      if (model.plan?.host === host.id) return [planPart(model.plan, report)]
      const update = report.update
      if (update === undefined) return [toolsPart(report, host)]
      return UpdateWords.isLive(update) ? [updatePart(host, update)] : [updatePart(host, update), toolsPart(report, host)]
    }

    const nameEditor = (host: FleetHost) =>
      h.div.class(styles.field).children(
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
          .class(buttonClasses.secondarySm)
          .children('Rename'),
        h.button
          .attr('type', 'button')
          .on('click', HostsMessage.EditToggled({ editor: 'name' }))
          .class(buttonClasses.ghostSm)
          .children('Cancel'),
      )

    const forgetPreview = (host: FleetHost, summary: string) =>
      h.div
        .attr('role', 'alert')
        .attr('data-fleet-forget-preview', host.id)
        .class(styles.forget)
        .children(
          h.span.class(styles.forgetText).children(summary),
          h.div.class(styles.field).children(
            h.button
              .attr('type', 'button')
              .attr('data-fleet-forget-confirm', host.id)
              .on('click', HostsMessage.ForgetConfirmed({ host: host.id }))
              .class(buttonClasses.danger)
              .children('Remove'),
            h.button.attr('type', 'button').on('click', HostsMessage.ForgetCancelled()).class(buttonClasses.ghostSm).children('Cancel'),
          ),
        )

    /** The opened machine: what a person was asked first, then its parts in one column, or two when something stands beside them; one under the other where the pane is narrow. */
    const opened = (input: {
      readonly id: string
      readonly first?: ReadonlyArray<View.Content<HostsMsg>>
      readonly below?: ReadonlyArray<View.Content<HostsMsg>>
      readonly left: ReadonlyArray<View.Content<HostsMsg>>
      readonly right: ReadonlyArray<View.Content<HostsMsg>>
    }) =>
      h.div
        .attr('data-fleet-controls', input.id)
        .attr('id', `fleet-controls-${input.id}`)
        .class(styles.controls)
        .children(
          ...(input.first ?? []),
          h.div
            .class(input.right.length > 0 ? styles.columns : styles.oneColumn)
            .children(
              h.div.class(styles.column).children(...input.left, ...(input.below ?? [])),
              ...(input.right.length > 0 ? [h.div.class(styles.column).children(...input.right)] : []),
            ),
        )

    const controls = (host: FleetHost) => {
      const report = model.tools[host.id]
      const tools = toolsSide(host, report)
      const priority =
        report?.tools.some(tool => tool.updates || (!isDisk(tool) && !isFine(tool) && tool.finding !== 'unknown')) ||
        report?.update !== undefined ||
        model.plan?.host === host.id
      return opened({
        id: host.id,
        first: [
          ...(model.forget?.host === host.id ? [forgetPreview(host, model.forget.summary)] : []),
          ...(model.editing === 'name' ? [nameEditor(host)] : []),
          // A paused host, or one outside its hours, is away on purpose: it needs no advice until work may go there again.
          ...(host.absence === null || awayOnPurpose(host) || model.join?.machine === host.id ? [] : [absenceNote(host, host.absence)]),
          ...(host.connected || host.lastReading === undefined
            ? []
            : [
                h.span
                  .attr('data-fleet-reading-age', '')
                  .class(styles.meta)
                  .children(`The numbers above are from ${ago(host.lastReading.at, model.now)}.`),
              ]),
        ],
        left: [
          ...machinePart([
            { mask: iconMasks.monitor, label: 'System', text: [systemOf(host), host.cpus > 0 ? plural(host.cpus, 'cpu') : ''].filter(Boolean).join(' · ') },
            { mask: iconMasks.at, label: 'Id', text: host.name === '' ? '' : host.id },
          ]),
        ],
        below: [settingsPart(host), ...(priority ? [] : tools), ...nowPart(host)],
        right: priority ? tools : [],
      })
    }

    const rowChevron = (open: boolean) => h.span.attr('aria-hidden', 'true').class(open ? `${styles.chevron} ${styles.chevronOpen}` : styles.chevron)

    const meters = (input: {
      readonly owner: string
      readonly open: boolean
      readonly freeDiskBytes?: number | null
      readonly reading: HostReading | null
      /** Why there is no reading at all, for a row without one. */
      readonly noReading?: string
      readonly slots: RowSlots
      readonly stale?: boolean
      /** Leaves the reason of a dash to its own label, where the row already says it. */
      readonly quiet?: boolean
    }) => {
      const { owner, reading, noReading = '', slots, stale = false, quiet = false } = input
      const entries = metersOf(reading, noReading, slots)
      const latest = Math.max(model.now, model.history.at(-1)?.at ?? 0)
      const samples = new Map(model.history.map(point => [Math.round((latest - point.at) / pollMillis), point.hosts[owner]]))
      const trend = (kind: string, label: string) => {
        const values = Array.from({ length: historyPoints }, (_, i) => samples.get(historyPoints - i - 1)?.[kind] ?? null)
        const known = values.filter(value => value !== null)
        const range = known.length === 0 ? 'unavailable' : `${percent(Math.min(...known) * 100)} to ${percent(Math.max(...known) * 100)} of capacity`
        return h.span
          .attr('data-fleet-history', kind)
          .attr('role', 'img')
          .attr('aria-label', `${label}, last two minutes: ${range}`)
          .class(styles.history)
          .children(
            ...values.map((value, i) =>
              h.span
                .key(String(i))
                .attr('data-fleet-sample', value === null ? 'gap' : 'known')
                .class(styles.sample)
                .style({ height: `${value === null ? 0 : Math.max(6, Math.min(100, value * 100))}%` }),
            ),
          )
      }
      const summary = entries.flatMap(({ kind, label, measure }) =>
        (kind === 'cpu' || kind === 'memory') && measure !== null ? [`${label} ${measure.text}`] : [],
      )
      const free = input.freeDiskBytes ?? reading?.disk?.availableBytes
      if (free !== undefined) summary.push(`${gb(free)} free`)
      const tone = stale ? styles.metersStale : ''
      return [
        ...(input.open || summary.length === 0 ? [] : [h.span.attr('data-fleet-summary', '').class(`${styles.summary} ${tone}`).children(summary.join(' · '))]),
        h.div
          .attr('data-fleet-meters', reading === null ? 'none' : stale ? 'stale' : '')
          .class(
            [
              styles.meters,
              ...(input.open ? [] : [styles.wideOnly]),
              ...(reading === null ? [styles.metersNone] : []),
              ...(stale ? [styles.metersStale] : []),
            ].join(' '),
          )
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
                  trend(entry.kind, entry.label),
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
                trend(entry.kind, entry.label),
              )
            }),
            // The dashes' own labels already say it to a screen reader.
            ...(quiet ? [] : missingLines(entries)).map(line =>
              h.span.attr('aria-hidden', 'true').attr('data-fleet-meter-missing', '').class(styles.meterMissing).children(line),
            ),
          ),
      ]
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
              h.span.class(styles.columnsHost).children('Machine'),
              h.span.class(styles.columnsHost).children('Status'),
              h.div.class(styles.meters).children(...meterColumns.map(column => h.span.class(styles.meterLabel).children(column.label))),
            ),
        )

    /** This server's machine opens like the others, with what it can say: it takes no work, and nothing here updates its tools. */
    const localRow = (reading: HostReading) => {
      const open = model.open === localId
      const cores = reading.host.cores > 0 ? plural(reading.host.cores, 'cpu') : ''
      return h.li
        .key('fleet-local')
        .attr('data-fleet-local', '')
        .class(styles.item)
        .children(
          h.button
            .attr('type', 'button')
            .attr('aria-expanded', open ? 'true' : 'false')
            .attr('aria-controls', `fleet-controls-${localId}`)
            .on('click', HostsMessage.Toggled({ host: localId }))
            .class(styles.row)
            .children(
              h.span.attr('aria-hidden', 'true').class(`${styles.dot} ${styles.dotTone.success}`),
              h.span
                .class(styles.main)
                .children(
                  h.span.class(styles.nameRow).children(h.span.attr('data-fleet-name', '').class(styles.name).children(reading.host.name), rowChevron(open)),
                  h.span.class(`${styles.detail} ${styles.wideOnly}`).children('This machine'),
                ),
              h.span
                .class(styles.state)
                .children(h.span.class(styles.statusTone.success).children('Ready'), h.span.class(styles.seen).children('Last seen now')),
              ...meters({ open, owner: localId, reading, slots: localSlots, quiet: true }),
            ),
          ...(open
            ? [
                opened({
                  id: localId,
                  left: machinePart([{ mask: iconMasks.monitor, label: 'System', text: [reading.host.platform ?? '', cores].filter(Boolean).join(' · ') }]),
                  below: model.here !== null && current(model.here) ? [toolsPart(model.here, null)] : [],
                  right: model.here === null || current(model.here) ? [] : [toolsPart(model.here, null)],
                }),
              ]
            : []),
        )
    }

    /** A command to run in a terminal, with its copy button. */
    const commandBox = (box: { readonly command: string; readonly copied: boolean; readonly mark: string; readonly asked: typeof HostsMessage.Type }) =>
      h.div.class(styles.codeBox).children(
        // A line breaks between words, never inside `--id`.
        h.pre
          .class(styles.code)
          .children(...box.command.split(/(\s+)/u).map(word => (word.trim() === '' ? word : h.span.class(styles.codeWord).children(word)))),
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

    /**
     * The row's button and its dots. Set up, Update and Reconnect open the command that does it, Pause asks for how long,
     * and the dots hold what is rarely wanted; nothing runs on the machine from here.
     */
    const rowActions = (host: FleetHost) => {
      const step = nextStepOf(host)
      const name = nameOf(host)
      const joining = model.join?.machine === host.id
      const menuOpen = (kind: 'pause' | 'more') => model.menu?.host === host.id && model.menu.kind === kind
      const menuAsked = (kind: 'pause' | 'more') => HostsMessage.MenuToggled({ menu: menuOpen(kind) ? null : { host: host.id, kind } })
      const quick = () => {
        if (step === null) return []
        const asked = {
          resume: HostsMessage.Resumed({ host: host.id }),
          pause: menuAsked('pause'),
          'set-up': joining ? HostsMessage.JoinClosed() : HostsMessage.SetUpAsked({ machine: host.id }),
          update: HostsMessage.Toggled({ host: host.id }),
          reconnect: HostsMessage.Toggled({ host: host.id }),
        }[step]
        const label = { resume: 'Resume', pause: 'Pause', 'set-up': 'Set up', update: 'Update', reconnect: 'Reconnect' }[step]
        const button = h.button
          .attr('type', 'button')
          .attr('id', menuId(host.id, 'pause'))
          .attr('aria-label', `${label} ${name}`)
          .attr(`data-fleet-quick-${step}`, host.id)
          .on('click', asked)
          .attr('data-tip', label)
          .class(step === 'pause' || step === 'reconnect' ? `${buttonClasses.iconSm} ${phoneTargets}` : `${buttonClasses.secondarySm} ${styles.quick}`)
        return step === 'pause'
          ? [
              button
                .attr('aria-haspopup', 'menu')
                .attr('aria-expanded', menuOpen('pause') ? 'true' : 'false')
                .children(iconOf(iconMasks.pause)),
            ]
          : [button.children(step === 'reconnect' ? iconOf(iconMasks.refresh) : label)]
      }
      return h.div.class(styles.actions).children(
        ...quick(),
        h.button
          .attr('type', 'button')
          .attr('id', menuId(host.id, 'more'))
          .attr('data-fleet-more', host.id)
          .attr('aria-label', `More for ${name}`)
          .attr('data-tip', 'More')
          .attr('aria-haspopup', 'menu')
          .attr('aria-expanded', menuOpen('more') ? 'true' : 'false')
          .on('click', menuAsked('more'))
          .class(`${buttonClasses.iconSm} ${phoneTargets}`)
          .children(h.span.attr('aria-hidden', 'true').class(model.copiedHost === idCopyKey(host.id) ? iconMasks.check : iconMasks.dots)),
      )
    }

    /** The one open menu, of whichever row: how long to pause, or the rare actions with the one that removes last. */
    const rowMenu = () => {
      const shown = model.menu
      const host = model.hosts?.find(candidate => candidate.id === shown?.host)
      if (shown === null || host === undefined) return []
      const pausing = shown.kind === 'pause'
      const entries = pausing
        ? pauses.map(({ label, minutes }) => ({ value: String(minutes), label, mark: 'data-fleet-pause' }))
        : [
            { value: 'rename', label: 'Rename', mark: 'data-fleet-rename' },
            { value: 'copy-id', label: 'Copy id', mark: 'data-fleet-copy-id' },
            ...(host.paused || nextStepOf(host) === 'pause' ? [] : [{ value: 'pause', label: 'Pause until resumed', mark: 'data-fleet-pause' }]),
            { value: 'forget', label: 'Remove…', mark: 'data-fleet-forget' },
          ]
      return [
        Menu(h, {
          key: `fleet-menu-${shown.kind}-${host.id}`,
          props: {
            open: true,
            id: `${menuId(host.id, shown.kind)}-list`,
            triggerId: menuId(host.id, shown.kind),
            anchor: menuId(host.id, shown.kind),
            items: entries.map(({ value, label }) => ({ value, label })),
            side: 'bottom',
            align: 'end',
          },
          onEmit: {
            Picked: ({ value }) => HostsMessage.MenuPicked({ host: host.id, value }),
            Highlighted: () => undefined,
            RequestedQuery: () => undefined,
            Settled: () => undefined,
            RequestedOpen: () => undefined,
            RequestedClose: () => HostsMessage.MenuToggled({ menu: null }),
          },
          view: menu =>
            menu.positioner(h.div.class(headerChip.positioner)).children(
              menu
                .popup(h.div.class(headerChip.popup))
                .attr('aria-label', pausing ? `Pause ${nameOf(host)} for` : `More for ${nameOf(host)}`)
                .children(
                  ...entries.flatMap(({ value, label, mark }) => [
                    ...(value === 'forget' ? [h.div.attr('role', 'separator').class(headerChip.separator)] : []),
                    menu.item({ element: h.div, value }).class(headerChip.entry).attr(mark, value).children(label),
                  ]),
                ),
            ),
        }),
      ]
    }

    /** Under a closed row's name: its update while there is one, else what its tools need. */
    const problemLine = (update: HostToolsUpdate | undefined, attention: string | null) => {
      if (update !== undefined) {
        const [mark, tone] = updateMarks[update.state]
        return [
          h.span
            .attr('data-fleet-update-line', update.state)
            .class(`${styles.attention} ${styles.wideOnly}`)
            .children(iconOf(mark, tone), h.span.children(UpdateWords.rowLineOf(update))),
        ]
      }
      return attention === null
        ? []
        : [
            h.span
              .attr('data-fleet-tool-line', '')
              .class(`${styles.attention} ${styles.wideOnly}`)
              .children(h.span.attr('aria-hidden', 'true').class(`${iconMasks.triangleAlert} ${styles.toolWarning}`), h.span.children(attention)),
          ]
    }

    const hostRow = (host: FleetHost) => {
      const status = statusOf(host, model.now, model.tools[host.id])
      const open = model.open === host.id
      const kept = host.connected ? model.readings[host.id] : undefined
      const stale = kept !== undefined && isStale(kept, model.now)
      // A machine that is away keeps its last numbers, dimmed; its opened row says how old they are.
      const last = host.connected ? undefined : host.lastReading?.status
      const detail = detailOf(host, model.titles, model.now)
      const report = model.tools[host.id]
      // The status beside it already says a low disk.
      const attention = attentionOf(
        problemsOf(report).filter(tool => status !== lowDisk || !isDisk(tool)),
        here,
      )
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
                  rowChevron(open),
                ),
                // The opened row says it in full below.
                ...(open || detail.text === ''
                  ? []
                  : [h.span.attr(detail.mark, '').class(`${styles.detail} ${styles.detailCut} ${styles.wideOnly}`).children(detail.text)]),
                ...(open ? [] : problemLine(report?.update, attention)),
              ),
              h.span.class(styles.state).children(
                h.span.attr('data-fleet-status', '').attr('data-tone', status.tone).class(styles.statusTone[status.tone]).children(status.label),
                kept !== undefined && stale
                  ? h.span
                      .attr('data-fleet-stale', '')
                      .class(styles.statusTone.warning)
                      .children(`Out of date · read ${ago(kept.at, model.now)}`)
                  : h.span
                      .attr('data-fleet-seen', '')
                      .class(styles.seen)
                      .children(host.connected ? 'Last seen now' : host.lastSeenAt === 0 ? 'Never seen' : `Last seen ${ago(host.lastSeenAt, model.now)}`),
              ),
              ...meters({
                open,
                owner: host.id,
                reading: kept?.reading ?? last ?? null,
                noReading: host.connected ? 'That machine has not answered yet.' : 'Not connected, so there is no number to show.',
                freeDiskBytes: host.freeDiskBytes,
                slots: slotsOf(host),
                stale: stale || last !== undefined,
                // Its status already says it is away.
                quiet: last !== undefined,
              }),
            ),
          rowActions(host),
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

    /** The plan of every machine, one block each; the ones with nothing to do share the last line. */
    const everyPlan = (shown: typeof PlanShown.Type) => {
      const plans = shown.answer?.machines ?? []
      const blocks = plans.filter(plan => plan.blocked === null && plan.steps.length > 0)
      const rest = UpdateWords.restOf(plans)
      return h.section
        .attr('aria-label', 'Update every machine')
        .attr('data-fleet-plan', 'every')
        .class(styles.join)
        .children(
          h.span.class(styles.partTitle).children('Update every machine'),
          ...planChanged(shown),
          ...(shown.answer === null ? [planReading()] : []),
          ...blocks.map(plan =>
            h.div
              .key(plan.host)
              .attr('data-fleet-plan-machine', plan.host)
              .class(styles.part)
              .children(
                h.div
                  .class(styles.partHead)
                  .children(
                    h.span.class(styles.partTitle).children(plan.name),
                    ...(plan.busy === null || UpdateWords.runnable(plan).length === 0
                      ? []
                      : [h.span.attr('data-fleet-plan-busy', '').children(`${plan.busy.replace(/\.$/u, '')}: skipped if it still is`)]),
                  ),
                ...(UpdateWords.runnable(plan).length === 0 ? [] : planDisk(model.tools[plan.host])),
                planSteps(plan),
              ),
          ),
          ...(rest === '' ? [] : [h.span.attr('data-fleet-plan-rest', '').class(styles.planRest).children(rest)]),
          planFoot(shown, UpdateWords.counted(plans, true).machines > 1 ? 'One machine at a time.' : ''),
        )
    }

    /** How far an update of every machine is, or what came of it. */
    const everyLine = () => {
      const every = UpdateWords.everyOf(Object.values(model.tools))
      if (every === null) return []
      return [
        h.div
          .attr('role', 'status')
          .attr('data-fleet-update-every-line', every.live ? 'live' : 'ended')
          .class(styles.attention)
          .children(
            h.span.class(every.live ? textShimmer : '').children(every.line),
            every.live
              ? h.button
                  .attr('type', 'button')
                  .attr('data-fleet-update-every-stop', '')
                  .on('click', HostsMessage.UpdateEnded({ hosts: every.hosts }))
                  .class(buttonClasses.ghostSm)
                  .children('Stop')
              : dismiss(every.hosts),
          ),
      ]
    }
    const everyShown = model.plan?.host === null
    const canUpdate = !everyShown && Object.values(model.tools).some(report => !UpdateWords.isLive(report.update) && report.tools.some(tool => tool.updates))

    const hosts = model.hosts ?? []
    const own = model.local === null ? 0 : 1
    const connected = hosts.filter(host => host.connected).length + own
    const paused = hosts.filter(host => host.paused).length
    const counts = [plural(hosts.length + own, 'machine'), `${connected} connected`, ...(paused === 0 ? [] : [`${paused} paused`])].join(' · ')
    const body =
      model.hosts === null
        ? model.error === null
          ? h.p.attr('role', 'status').class(styles.notice).children('Loading machines…')
          : h.div
              .attr('data-fleet-state', 'error')
              .children(
                PanelParts.failedRead(h, { title: 'Couldn’t read the machines. Nothing was changed.', reason: model.error, retry: HostsMessage.Retried() }),
              )
        : hosts.length === 0
          ? h.p
              .attr('role', 'status')
              .attr('data-fleet-state', 'empty')
              .class(styles.notice)
              .children('No machine has joined yet. Add a machine, then send it threads, tests and commands.')
          : h.ul
              .attr('aria-label', 'Machines')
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
            h.div.class(styles.add).children(
              ...(canUpdate
                ? [
                    h.button
                      .attr('type', 'button')
                      .attr('data-fleet-update-every', '')
                      .on('click', HostsMessage.PlanAsked({ host: null }))
                      .class(buttonClasses.secondary)
                      .attr('data-tip', 'Update the tools on every machine')
                      .attr('aria-label', 'Update the tools on every machine')
                      .children(
                        h.span.class(styles.wideOnly).children('Update every machine…'),
                        h.span.class(styles.phoneOnly).children(iconOf(iconMasks.refresh), 'Update all'),
                      ),
                  ]
                : []),
              h.button
                .attr('type', 'button')
                .attr('data-fleet-add', '')
                .on('click', HostsMessage.JoinAsked())
                .class(buttonClasses.secondary)
                .attr('aria-label', 'Add a machine')
                .attr('data-tip', 'Add a machine')
                .children(h.span.class(styles.wideOnly).children('Add a machine'), h.span.class(styles.phoneOnly).children(iconOf(iconMasks.plus))),
            ),
          ),
        // The command for a machine already in the list stands in its own row.
        ...(model.join === null || hosts.some(host => host.id === model.join?.machine) ? [] : [joinSection(model.join)]),
        ...(model.error === null || model.hosts === null
          ? []
          : [h.p.attr('role', 'status').attr('data-fleet-state', 'error').class(styles.error).children(model.error)]),
        ...(hosts.length === 0 ? [] : [usageNote()]),
        ...(model.plan?.host === null ? [everyPlan(model.plan)] : everyLine()),
        body,
        ...rowMenu(),
        // With no machine yet and no join command open, the ones that could join are offered here, one press each.
        ...(hosts.length === 0 && model.hosts !== null && model.join === null ? candidateList(model.candidates) : []),
      )
  },
})

export const HostsPanel = HostsPanelNoDeps.pipe(
  Component.provide([
    LoadHosts.layer,
    CheckTools.layer,
    PlanUpdate.layer,
    EndUpdate.layer,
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
