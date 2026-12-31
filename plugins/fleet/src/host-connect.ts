import { contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, callerRootedAtOwner, CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { Effect, Option, Redacted, Schema } from 'effect'
import { HostHours } from './allowed-hours.ts'
import { FleetFailure, type fleetHostConnect, type FleetHost, type HostStartStep } from './contracts.ts'
import type { Coordinator } from './coordinator.ts'
import type { NotrecodeCaller } from './protocol.ts'

/**
 * `fleet.hostConnect`: what a click on a machine under "Runs on" does when no NOTREcode is paired there yet. Start, pair
 * and keep are one call in one scope, so wherever it stops, the start and the pairing are undone together. The pairing
 * itself is the paired-servers plugin's, called by id: a home without that plugin has no servers to pair with.
 */

const Servers = Schema.Struct({ servers: Schema.Array(Schema.Struct({ name: Schema.String, url: Schema.String })) })
const StartInput = Schema.Struct({ server: Schema.String })

/** The person `callerIsOwner` let through, as the worker judges them again. */
const callerOf = (participant: Participant): NotrecodeCaller => ({
  owner: true,
  kind: participant.kind,
  id: participant.id,
  ...(participant.onBehalfOf === undefined ? {} : { onBehalfOf: participant.onBehalfOf.id }),
  ...(participant.installation === undefined ? {} : { installation: participant.installation }),
})

const labelOf = (host: FleetHost) => (host.name === '' ? host.id : host.name)

/** Whether a server or machine name means this host, the way "Runs on" folds the two lists into one row. */
const names = (host: FleetHost, name: string) => [host.id.toLowerCase(), host.name.toLowerCase()].includes(name.toLowerCase())

/** Whether the person whose machines these are makes this call themselves: no agent, no guest, nobody acting for them. */
const callerIsOwner = Effect.gen(function* () {
  const { participant } = yield* CurrentInvocation

  return (yield* callerRootedAtOwner) && (yield* callerIsPerson) && !isGuestSubject(participant.id)
})

/**
 * Why no new thread may start on this host now: the person's own settings for it, never whether it answers. The allowed
 * hours keep agents off a machine, not the person who set them (`byOwner`).
 */
const closedTo = (host: FleetHost, byOwner: boolean): FleetFailure | undefined => {
  const label = labelOf(host)
  if (!host.takesThreads)
    return new FleetFailure({ message: `${label} is not for threads`, hint: 'Choose another machine, or change that for it on the Fleet page.' })
  if (host.paused) return new FleetFailure({ message: `${label} is paused`, hint: 'Choose another machine, or resume it on the Fleet page.' })
  const hours = byOwner ? undefined : host.hours?.allowed
  if (hours !== undefined && !HostHours.at(hours, WallClock.currentTimeMillis()).open)
    return new FleetFailure({
      message: `${label} is outside its allowed hours (${HostHours.words(hours)})`,
      hint: 'Choose another machine, or wait until it opens. Only the person whose machine it is can start a thread there now.',
    })
  return undefined
}

export const hostConnect = (coordinator: Coordinator, hostList: Effect.Effect<ReadonlyArray<FleetHost>>) => {
  const run = (input: typeof fleetHostConnect.input.Type) =>
    Effect.gen(function* () {
      const { participant } = yield* CurrentInvocation
      if (!(yield* callerIsOwner))
        return yield* new FleetFailure({
          message: 'only the person whose machines these are can start NOTREcode on one',
          hint: 'Ask them to choose that machine under “Runs on” in a new thread.',
        })
      const host = (yield* hostList).find(candidate => candidate.id === input.host)
      if (host === undefined)
        return yield* new FleetFailure({
          message: `the fleet knows no machine ${input.host}`,
          hint: '`notre fleet machines` lists the machines it knows, by id.',
        })
      const closed = closedTo(host, true)
      if (closed !== undefined) return yield* closed
      const label = labelOf(host)
      if (!host.connected) return yield* new FleetFailure({ message: `${label} is offline`, hint: 'Start that machine, or choose another one.' })

      const kernel = yield* Kernel
      // What this click is doing there, as it happens: the row under the chip says it while it runs, and nothing of it
      // outlives the call, whichever way it ends.
      const step = (next: HostStartStep | null) => coordinator.announceStep(host.id, next)
      yield* Effect.addFinalizer(() => step(null))
      yield* step('reaching')
      const listed = yield* kernel.invokeEncoded('web.servers', {}).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Servers)),
        Effect.mapError(
          () =>
            new FleetFailure({
              message: 'the paired servers could not be read',
              hint: 'Enable the paired-servers plugin: `notre plugins enable paired-servers`.',
            }),
        ),
      )
      const paired = listed.servers.find(server => names(host, server.name))
      const origin = yield* coordinator
        .notrecodeOrigin(host.id)
        .pipe(Effect.mapError(error => new FleetFailure({ message: `no local address could be opened for ${label}: ${error.message}`, hint: 'Retry.' })))
      // A pairing a person made at another address is theirs: it is never replaced on a click.
      if (paired !== undefined && paired.url !== origin)
        return yield* new FleetFailure({
          message: `${label} is already paired at ${paired.url}, and does not answer there`,
          hint: `Run \`notre serve\` on ${label}, then retry.`,
        })

      yield* step('starting')
      const running = yield* coordinator.startNotrecode({ workerId: host.id, caller: callerOf(participant) }).pipe(
        Effect.mapError(
          error =>
            new FleetFailure({
              message: `${label}: ${error._tag === 'LeaseExpired' ? 'the connection to it was lost' : error.message}`,
              hint: error._tag === 'LeaseExpired' ? 'Check that it is on and connected, then retry.' : error.hint,
            }),
        ),
      )
      const name = paired?.name ?? host.id
      // The token of an earlier pairing outlives a restart there; asking with it spares a new one per click.
      const known =
        paired !== undefined &&
        (yield* kernel
          .invokeEncoded('web.serverInvoke', { server: name, operation: 'runtime.info', input: {} })
          .pipe(Effect.timeout('10 seconds'), Effect.option, Effect.map(Option.isSome)))
      const pair = kernel.invokeEncoded('servers.add', { name, url: running.origin, code: Redacted.value(running.code), replace: paired !== undefined }).pipe(
        Effect.timeout('30 seconds'),
        Effect.mapError(() => new FleetFailure({ message: `NOTREcode started on ${label}, but could not be paired`, hint: 'Retry.' })),
      )
      const keep = running.keep.pipe(
        Effect.mapError(
          () => new FleetFailure({ message: `the connection to ${label} was lost while it was pairing`, hint: 'Check that it is on, then retry.' }),
        ),
      )
      const forget = Effect.ignore(kernel.invokeEncoded('servers.remove', { name, confirm: true }))
      // A pairing a person already made still answered: nothing is paired here, so the row never says it is.
      if (!known) yield* step('pairing')
      yield* Effect.uninterruptibleMask(restore =>
        restore(known ? Effect.void : Effect.asVoid(pair)).pipe(
          Effect.andThen(keep),
          Effect.onError(() => (paired === undefined ? forget : Effect.void)),
        ),
      )

      return { server: name, started: running.started }
    }).pipe(Effect.scoped)

  /** A paired server on a host that is closed to threads takes no new one either, whichever way it was paired. */
  const guard = contributeEach({
    select: operation => operation.id === 'web.serverStart',
    build: () => ({
      phase: 'admit',
      name: 'fleet-host-open',
      guard: input =>
        Effect.gen(function* () {
          const asked = Schema.decodeUnknownOption(StartInput)(input)
          if (Option.isNone(asked)) return Verdict.allow
          const host = (yield* hostList).find(candidate => names(candidate, asked.value.server))
          const closed = host === undefined ? undefined : closedTo(host, yield* callerIsOwner)

          return closed === undefined ? Verdict.allow : Verdict.deny(`${closed.message}. ${closed.hint}`)
        }),
    }),
  })

  return { run, guard }
}
