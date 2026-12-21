import { type CliFailure, defineCliCommand, failure, Output, render, Server } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { TableLayout } from '@notrecode/runtime-contracts/render'
import { Clock, Effect, Schema, Terminal } from 'effect'
import { type FleetHost, fleetEnroll, fleetHosts, fleetHostSet, fleetWorkers, type WorkerSummary } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * What a read says when nothing on this installation hosts a coordinator: the subject an empty result would print, and
 * one command to change that. Both lines fit 80 cells, and the switches the hint does not name are in `notre help fleet`.
 */
const noCoordinator = () => failure('no fleet coordinator on this installation', '`notre config set fleet.enabled true` — then `notre serve` hosts it.')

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

/** A host's state as one cell: `paused · 59 min left`, `paused until resumed`, or its status, as the panel words it. */
const hostState = (host: FleetHost, now: number) => {
  if (!host.paused && host.denied !== null) return 'needs enrolling (credential refused)'
  if (!host.paused && host.status === 'offline' && host.landing.length > 0) return `offline · landing lane ${host.landing.map(gate => gate.lane).join(', ')}`
  if (!host.paused) return host.status
  if (host.pausedUntil === null) return 'paused until resumed'
  return `paused · ${Math.max(1, Math.ceil((host.pausedUntil - now) / 60_000))} min left`
}

const hostTable = (hosts: ReadonlyArray<FleetHost>, now: number) => ({
  columns: ['host', 'state', 'slots', 'busy', 'weight', 'note'],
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
            subject: 'no hosts known',
            scope: 'to this coordinator',
            next: { command: 'notre fleet enroll', why: 'prints the join command for the other machine' },
          }),
          line => out.line(line),
        )
      : Effect.gen(function* () {
          const width = yield* terminalWidth
          const now = yield* Clock.currentTimeMillis
          const table = TableLayout.lines({ table: hostTable(known.hosts, now), after: [], width })
          yield* Effect.forEach(table, row => out.line(row.text), { discard: true })
          const paused = known.hosts.filter(host => host.paused).length
          yield* out.status(
            `${TextKit.plural({ count: known.hosts.length, one: 'host' })} · ${known.hosts.filter(host => host.connected).length} connected · ${paused} paused`,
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

const hostArg = Schema.Struct({ host: Schema.String.annotate({ description: 'The host id `notre fleet hosts` lists.' }) })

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
