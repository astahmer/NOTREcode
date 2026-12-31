import { type CliFailure, defineCliCommand, failure, Output, render, Server } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { renderOutput, TableLayout } from '@notrecode/runtime-contracts/render'
import { Clock, Effect, Schema, Terminal } from 'effect'
import {
  type FleetHost,
  fleetEnroll,
  fleetHosts,
  fleetHostSet,
  fleetHostTools,
  fleetToolsUpdate,
  fleetToolsUpdateAll,
  fleetToolsUpdateStop,
  fleetWorkers,
  type WorkerSummary,
} from '../contracts.ts'
import { hostToolsRender, toolsUpdateRender, toolsUpdateStopRender } from '../tools-render.ts'
import { AllowedHours, HostHours } from '../allowed-hours.ts'
import type { HostAbsence } from '../host-absence.ts'
import { SshUses } from '../ssh-use.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * What a read says when nothing on this installation hosts a coordinator: the subject an empty result would print, and
 * one command to change that. Both lines fit 80 cells, and the switches the hint does not name are in `notre help fleet`.
 */
const noCoordinator = () => failure('no fleet coordinator on this installation', '`notre config set fleet.enabled true` — then `notre serve` machines it.')

/**
 * The failure this CLI's own target resolution raises for a `--server` name nothing is paired under: it names the flag
 * that is wrong, so it is the one `not_found` the fleet does not relabel.
 */
const unpaired = (error: CliFailure) => error.message.startsWith('no server is named ')

/**
 * A disabled plugin explains how to enable it instead of answering "unknown operation": the fleet coordinator rides on
 * the running server, so the server that hosts it decides. A fleet that is off there raises `not_found`, and the address
 * or token this installation is missing raises its own failure before the call is made (both end up naming `notre serve`,
 * the fix for either, and the command the person typed, so the hint is about the fleet and not about a generic server).
 */
export const onFleet = <A>(call: Effect.Effect<A, CliFailure>): Effect.Effect<A, CliFailure> =>
  call.pipe(
    Effect.catchIf(
      error => error.code === 'not_found' && !unpaired(error),
      () => noCoordinator(),
    ),
    // The coordinator is a feature of the running server, so "this installation has no server token" means the fleet
    // has nowhere to answer from. Say the fleet, not the generic server, or the person looks for a server they do not want.
    Effect.catchIf(
      error => error.code === 'operation_failed' && /no server token/u.test(error.message),
      () => noCoordinator(),
    ),
  )

const noFields = Schema.Struct({})

/** The terminal's cells, or the 80 a pipe and a CI log are readable at: the table is laid out where it is printed. */
const terminalWidth = Effect.gen(function* () {
  const terminal = yield* Terminal.Terminal
  const columns = yield* terminal.columns

  return columns > 0 ? columns : 80
})

/** Prints an output with the operation's exposure rendering, the same text every channel shows. */
const printed = Effect.fn('fleet printed')(function* <O, I>(spec: RenderSpec, output: O, input: I) {
  const out = yield* Output
  const rendered = renderOutput({ spec, output, input })
  yield* render(
    output,
    Effect.forEach(rendered?.lines ?? [], line => (line.status ? out.status(line.text) : out.line(line.text)), { discard: true }),
  )
})

/**
 * The platform cell: the platform the worker reported and the architecture it advertised beside it (`linux arm64`), which
 * is what a person needs to know before placing a program that runs an arm64 binary or an x64 one. A worker from before
 * the field reports `unknown`, and prints a dash: that reading is missing, never guessed from a name or a platform.
 */
const platformCell = (worker: WorkerSummary) => `${worker.platform} ${worker.arch === 'unknown' ? '—' : worker.arch}`

/**
 * The workers as columns: an id, a count and a comma-joined tool list have no space in them, so the layout keeps them
 * whole and only the prose (`linux arm64`, `3 blobs`) gives cells up on a narrow terminal.
 */
const workerTable = (workers: ReadonlyArray<WorkerSummary>) => ({
  columns: ['worker', 'slots', 'cpus', 'tools', 'platform', 'free disk', 'cached'],
  rows: workers.map(worker => [
    worker.id,
    `${worker.slots}`,
    `${worker.cpus}`,
    worker.tools.join(','),
    platformCell(worker),
    // A reading nothing measured is a dash: `0 GB` would read as a full disk, which is a refusal it never reported.
    worker.freeDiskBytes === null ? '-' : `${(worker.freeDiskBytes / 1024 ** 3).toFixed(1)} GB`,
    `${worker.cachedBlobs} blobs`,
  ]),
})

/** What `notre fleet enroll` was asked for: the id a token binds to, absent when any worker may spend it. */
interface EnrollOptions {
  readonly workerId: string | undefined
}

/**
 * Issues an enrollment token on the running coordinator and prints the command for the other machine.
 *
 * A token bound to an id is spent by that worker's first join, so the join line carries the id and the status line says
 * the token is one-shot: printing a reusable-looking command for a one-shot token is the refusal this flag would earn.
 */
const enroll = Effect.fn('fleet enroll')(function* (options: EnrollOptions) {
  const server = yield* Server
  const out = yield* Output
  const enrollment = yield* onFleet(server.invoke(fleetEnroll, options.workerId === undefined ? {} : { workerId: options.workerId }))
  const join = `notre worker join ${enrollment.url} --token ${enrollment.token}`
  const seconds = Math.round(enrollment.expiresInMs / 1000)
  yield* render(enrollment, out.line(options.workerId === undefined ? join : `${join} --id ${options.workerId}`))
  yield* out.status(
    options.workerId === undefined
      ? `the token stays valid for ${seconds} s; run this again for a fresh one`
      : `bound to ${options.workerId}, spent by its first join; valid for ${seconds} s`,
  )
})

/** The workers connected to the running coordinator, with what they advertise and how much they already cached. */
const workers = Effect.fn('fleet workers')(function* () {
  const server = yield* Server
  const out = yield* Output
  const connected = yield* onFleet(server.invoke(fleetWorkers, {}))
  // Totals summed from the rows above, never a guess: a coordinator with no worker reports none, not zero capacity.
  const total = (pick: (worker: WorkerSummary) => number) => connected.reduce((sum, worker) => sum + pick(worker), 0)
  yield* render(
    connected,
    connected.length === 0
      ? Effect.forEach(
          presentation.emptyState({
            subject: 'no workers connected',
            scope: 'to this coordinator',
            next: { command: 'notre fleet enroll', why: 'prints the join command for the other machine' },
          }),
          line => out.line(line),
        )
      : Effect.gen(function* () {
          const width = yield* terminalWidth
          const table = TableLayout.lines({ table: workerTable(connected), after: [], width })
          yield* Effect.forEach(table, row => out.line(row.text), { discard: true })
          yield* out.status(
            `${TextKit.plural({ count: connected.length, one: 'worker' })} · ${total(worker => worker.slots)} slots · ${total(worker => worker.cpus)} cpus · ${total(worker => worker.cachedBlobs)} cached blobs · \`notre tests run\` plans against these`,
          )
        }),
  )
})

/** `notre fleet enroll`: the token and the join line for the machine that will run the work. */
export const fleetEnrollCommand = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({
    workerId: Schema.optionalKey(
      Schema.String.annotate({
        description: "Bind the token to this worker id; it is spent by that worker's first join (default: reusable by any worker until it expires).",
      }),
    ),
  }),
  run: ({ flags }) => enroll({ workerId: flags.workerId }),
})

export const fleetWorkersCommand = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({}),
  run: workers,
})

/** The states a plain `offline` would hide: a host that needs a person before its worker can come back. */
const absentStates = {
  'worker-outdated': 'needs an update',
  'server-outdated': 'server needs an update',
  'signed-out': 'needs enrolling',
  'never-joined': 'never connected',
} as const satisfies { readonly [Cause in Exclude<HostAbsence['cause'], 'not-running'>]: string }

/** Paused, or outside its hours with nothing a person must fix first: it needs no advice until work may go there again. */
const awayOnPurpose = (host: FleetHost) =>
  host.paused || (host.hours?.open === false && (host.absence === null || host.absence.cause === 'not-running' || host.absence.cause === 'never-joined'))

const absentState = (host: FleetHost) =>
  awayOnPurpose(host) || host.absence === null || host.absence.cause === 'not-running' ? undefined : absentStates[host.absence.cause]

/** Each host without a worker that is not away on purpose: why, and the command that brings it back. */
const absenceLines = (hosts: ReadonlyArray<FleetHost>) =>
  hosts.flatMap(host =>
    awayOnPurpose(host) || host.absence === null ? [] : ['', `${host.id}: ${host.absence.sentence}`, `  ${host.absence.next} ${host.absence.command}`],
  )

/** Each host that got work over ssh, which its state and its busy count do not show. */
const sshUseLines = (hosts: ReadonlyArray<FleetHost>, now: number) => {
  const lines = hosts.flatMap(host =>
    host.usedOverSsh === null ? [] : [`${host.id}: ${SshUses.words(host.usedOverSsh)} · ${TextKit.age({ now, at: host.usedOverSsh.at, style: 'detail' })}`],
  )
  return lines.length === 0 ? [] : ['', ...lines]
}

const hoursWords = (hours: AllowedHours) => HostHours.words(hours).replace(/^A/u, 'a')

/** A host's state as one cell: `paused · 59 min left`, `paused until resumed`, or its status, as the panel words it. */
const hostState = (host: FleetHost, now: number) => {
  const absent = absentState(host)
  if (absent !== undefined) return absent
  if (!host.paused && host.status === 'offline' && host.landing.length > 0) return `offline · landing lane ${host.landing.map(gate => gate.lane).join(', ')}`
  if (!host.paused) return host.hours?.open === false ? hoursWords(host.hours.allowed) : host.status
  if (host.pausedUntil === null) return 'paused until resumed'
  return `paused · ${Math.max(1, Math.ceil((host.pausedUntil - now) / 60_000))} min left`
}

/** The hours of each host its state does not show them for: open now, or paused. */
const hoursLines = (hosts: ReadonlyArray<FleetHost>, now: number) => {
  const lines = hosts.flatMap(host => {
    if (host.hours === null) return []
    const words = hoursWords(host.hours.allowed)
    return hostState(host, now) === words ? [] : [`${host.id}: ${words}, ${host.hours.allowed.timeZone} time`]
  })
  return lines.length === 0 ? [] : ['', ...lines]
}

const hostTable = (hosts: ReadonlyArray<FleetHost>, now: number) => ({
  columns: ['machine', 'state', 'slots', 'busy', 'weight', 'note'],
  rows: hosts.map(host => [
    host.name === '' ? host.id : `${host.name} (${host.id})`,
    hostState(host, now),
    `${host.slots}`,
    `${host.outstanding}`,
    `×${host.weight}`,
    host.note === '' ? '-' : host.note,
  ]),
})

/** Every machine the coordinator knows, connected or not, with its pause: what `notre fleet pause` and `resume` act on. */
const hosts = Effect.fn('fleet hosts')(function* () {
  const server = yield* Server
  const out = yield* Output
  const known = yield* onFleet(server.invoke(fleetHosts, {}))
  yield* render(
    known,
    known.hosts.length === 0
      ? Effect.forEach(
          presentation.emptyState({
            subject: 'no machines known',
            scope: 'to this coordinator',
            next: { command: 'notre fleet enroll', why: 'prints the join command for the other machine' },
          }),
          line => out.line(line),
        )
      : Effect.gen(function* () {
          const width = yield* terminalWidth
          const now = yield* Clock.currentTimeMillis
          const table = TableLayout.lines({ table: hostTable(known.hosts, now), after: [], width })
          yield* Effect.forEach(
            [...table.map(row => row.text), ...hoursLines(known.hosts, now), ...sshUseLines(known.hosts, now), ...absenceLines(known.hosts)],
            line => out.line(line),
            { discard: true },
          )
          const paused = known.hosts.filter(host => host.paused).length
          yield* out.status(
            `${TextKit.plural({ count: known.hosts.length, one: 'machine' })} · ${known.hosts.filter(host => host.connected).length} connected · ${paused} paused`,
          )
        }),
  )
})

/** Pauses one host: placement skips it from now on, and the work it already holds finishes there. */
const pause = Effect.fn('fleet pause')(function* (options: { readonly host: string; readonly minutes: number }) {
  const server = yield* Server
  const out = yield* Output
  const host = yield* onFleet(server.invoke(fleetHostSet, { host: options.host, pauseMinutes: options.minutes }))
  const now = yield* Clock.currentTimeMillis
  yield* render(host, out.line(`${host.id}: ${hostState(host, now)}; work it holds finishes, \`notre fleet resume ${host.id}\` lets new work in`))
})

/** Ends a host's pause now, so placement considers it again. */
const resume = Effect.fn('fleet resume')(function* (options: { readonly host: string }) {
  const server = yield* Server
  const out = yield* Output
  const host = yield* onFleet(server.invoke(fleetHostSet, { host: options.host, resume: true }))
  const now = yield* Clock.currentTimeMillis
  yield* render(host, out.line(`${host.id}: ${hostState(host, now)}`))
})

/** `mon,tue` or full names; the first name it does not know fails with the ones it does. */
const daysOf = (text: string) =>
  Effect.forEach(text.split(','), part => {
    const asked = part.trim().toLowerCase()
    const day = HostHours.days.find(name => name === asked || (asked.length >= 3 && name.startsWith(asked)))
    return day === undefined
      ? failure(`no day is named "${part.trim()}"`, `Use ${HostHours.days.join(', ')}, or their first three letters.`)
      : Effect.succeed(day)
  })

/** Sets the hours a host may run work, or lifts them. */
const hours = Effect.fn('fleet hours')(function* (options: { readonly host: string; readonly hours: AllowedHours | null }) {
  const server = yield* Server
  const out = yield* Output
  const host = yield* onFleet(server.invoke(fleetHostSet, { host: options.host, hours: options.hours }))
  const allowed = host.hours?.allowed
  yield* render(
    host,
    out.line(
      allowed === undefined
        ? `${host.id}: allowed at any time`
        : `${host.id}: ${hoursWords(allowed)}, ${allowed.timeZone} time; outside them it takes no work, \`notre fleet hours ${host.id} --always\` lifts them`,
    ),
  )
})

const hostArg = Schema.Struct({ host: Schema.String.annotate({ description: 'The machine id `notre fleet machines` lists.' }) })

export const fleetHostsCommand = defineCliCommand({
  args: noFields,
  flags: Schema.Struct({}),
  run: hosts,
})

export const fleetPauseCommand = defineCliCommand({
  args: hostArg,
  flags: Schema.Struct({
    minutes: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 * 24 * 60 })).annotate({
        description: 'Resume on its own after this many minutes (at most 7 days). Default: 0, paused until `notre fleet resume`.',
      }),
    ),
  }),
  run: ({ args, flags }) => pause({ host: args.host, minutes: flags.minutes ?? 0 }),
})

export const fleetResumeCommand = defineCliCommand({
  args: hostArg,
  flags: Schema.Struct({}),
  run: ({ args }) => resume({ host: args.host }),
})

export const fleetHoursCommand = defineCliCommand({
  args: hostArg,
  flags: Schema.Struct({
    from: Schema.optionalKey(AllowedHours.fields.from),
    to: Schema.optionalKey(AllowedHours.fields.to),
    days: Schema.optionalKey(Schema.String.annotate({ description: 'The days the hours start on, for example `mon,tue,wed`. Default: every day.' })),
    timeZone: Schema.optionalKey(
      Schema.String.annotate({ description: "The time zone both times are read in, for example `Europe/Paris`. Default: this machine's." }),
    ),
    always: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Lift the hours, so the machine takes work at any time.' })),
  }),
  run: ({ args, flags }) =>
    Effect.gen(function* () {
      const { from, to } = flags
      if (flags.always === true && from === undefined && to === undefined) return yield* hours({ host: args.host, hours: null })
      if (flags.always === true || from === undefined || to === undefined)
        return yield* failure(
          'the hours need a start and an end, or --always alone',
          `\`notre fleet hours ${args.host} --from 00:00 --to 08:00\`, or \`notre fleet hours ${args.host} --always\`.`,
        )
      const days = flags.days === undefined ? HostHours.days : yield* daysOf(flags.days)
      const timeZone = flags.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone

      return yield* hours({ host: args.host, hours: { days, from, to, timeZone } })
    }),
})

const optionalHost = (description: string) => Schema.Struct({ host: Schema.optionalKey(Schema.String.annotate({ description })) })
const approveFlag = Schema.optionalKey(
  Schema.String.annotate({
    description: 'The planId a call without it answered. Starts exactly those steps; when the plan changed since, nothing starts and the new plan comes back.',
  }),
)

const tools = Effect.fn('fleet tools')(function* (options: { readonly host: string | undefined; readonly check: 'stale' | 'now' | undefined }) {
  const server = yield* Server
  const input = {
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.check === undefined ? {} : { check: options.check }),
  }
  const answer = yield* onFleet(server.invoke(fleetHostTools, input))
  yield* printed(hostToolsRender, answer, input)
})

const toolsUpdate = Effect.fn('fleet tools update')(function* (options: { readonly host: string; readonly approve: string | undefined }) {
  const server = yield* Server
  const input = options.approve === undefined ? { host: options.host } : { host: options.host, approve: options.approve }
  const answer = yield* onFleet(server.invoke(fleetToolsUpdate, input))
  yield* printed(toolsUpdateRender, answer, input)
})

const toolsUpdateAll = Effect.fn('fleet tools update all')(function* (options: { readonly approve: string | undefined }) {
  const server = yield* Server
  const input = options.approve === undefined ? {} : { approve: options.approve }
  const answer = yield* onFleet(server.invoke(fleetToolsUpdateAll, input))
  yield* printed(toolsUpdateRender, answer, input)
})

const toolsUpdateStop = Effect.fn('fleet tools update stop')(function* (options: { readonly host: string | undefined }) {
  const server = yield* Server
  const input = options.host === undefined ? {} : { host: options.host }
  const answer = yield* onFleet(server.invoke(fleetToolsUpdateStop, input))
  yield* printed(toolsUpdateStopRender, answer, input)
})

export const fleetToolsCommand = defineCliCommand({
  args: optionalHost('The machine id `notre fleet machines` lists; omitted reads every machine.'),
  flags: Schema.Struct({
    check: Schema.optionalKey(
      Schema.Literals(['stale', 'now']).annotate({
        description: '`now` reads the tools again and waits for the answer; `stale` answers at once and reads when the last answer is over ten minutes old.',
      }),
    ),
    host: Schema.optionalKey(Schema.String.annotate({ description: 'The machine id `notre fleet machines` lists; omitted reads every machine.' })),
  }),
  run: ({ args, flags }) => tools({ host: args.host ?? flags.host, check: flags.check }),
})

export const fleetToolsUpdateCommand = defineCliCommand({
  args: optionalHost('The machine id `notre fleet machines` lists.'),
  flags: Schema.Struct({
    host: Schema.optionalKey(Schema.String.annotate({ description: 'The machine id `notre fleet machines` lists.' })),
    approve: approveFlag,
  }),
  run: ({ args, flags }) => {
    const host = args.host ?? flags.host
    if (host === undefined) return failure('no machine is named', 'Pass --host <machine>; `notre fleet machines` lists the machines it knows.')
    return toolsUpdate({ host, approve: flags.approve })
  },
})

export const fleetToolsUpdateAllCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({ approve: approveFlag }),
  run: ({ flags }) => toolsUpdateAll({ approve: flags.approve }),
})

export const fleetToolsUpdateStopCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    host: Schema.optionalKey(Schema.String.annotate({ description: 'The machine id `notre fleet machines` lists; omitted ends every update.' })),
  }),
  run: ({ flags }) => toolsUpdateStop({ host: flags.host }),
})
