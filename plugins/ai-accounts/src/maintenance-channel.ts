import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { type ClientError, connect } from '@notrecode/transport/client'
import type { WireError } from '@notrecode/kernel/errors'
import { Effect, Layer, Option, Redacted, Schedule, Schema, type Scope } from 'effect'
import { Socket } from 'effect/socket'
import type { MaintenancePeer } from './maintenance-contract.ts'
import { MaintenanceChannelFailure, MaintenancePeers, type MaintenancePeerOperation, type MaintenancePeersShape } from './maintenance.ts'

/**
 * The channel to enrolled machines over the transport every notrecode already serves: the peer's `notre serve` address and the
 * token this installation authenticates with there. The peer sees the principal its own channel authenticated, so the
 * fleet's grant check compares a real caller and no input can claim to be someone else. Nothing here runs an installer:
 * the peer runs its own `harness.update`, after its own grant check.
 */

/** What a peer's own error says, when it says it: its `message` or `reason`, and the next step it offers. */
const PeerWords = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
type PeerWords = typeof PeerWords.Type

/** A peer's own refusal in its own words; `OperationFailed` carries the operation's typed error one level down. */
const wordsIn = (error: WireError | ClientError): PeerWords => {
  const inner = error._tag === 'OperationFailed' ? Option.getOrUndefined(Schema.decodeUnknownOption(PeerWords)(error.error)) : undefined
  return inner ?? Option.getOrUndefined(Schema.decodeUnknownOption(PeerWords)(error)) ?? {}
}

const failure = (peer: MaintenancePeer, kind: 'unreachable' | 'lost' | 'refused', message: string, hint: string): MaintenanceChannelFailure =>
  new MaintenanceChannelFailure({ peerId: peer.peerId, kind, message, hint })

const enrolHint = (peer: MaintenancePeer) =>
  `Enroll it again with the address its \`notre serve\` listens on: \`notre harness peer-enroll --peer-id ${peer.peerId} --kind ${peer.kind} --principal ${peer.principal} --machine-id ${peer.machineId} --url ws://HOST:PORT --token-ref secret:ALIAS --yes\`.`

/** A request the peer received and did not answer is an unknown outcome, never a reason to replay an installer. */
const lost = (peer: MaintenancePeer, operation: MaintenancePeerOperation) =>
  failure(
    peer,
    'lost',
    `${peer.peerId} did not answer ${operation}; the call may have run there.`,
    'Check `notre harness receipts` and that machine itself before retrying: a lost answer is reconciled there, never replayed.',
  )

const ofWire = (peer: MaintenancePeer, operation: MaintenancePeerOperation, error: WireError | ClientError): MaintenanceChannelFailure => {
  if (error._tag === 'Disconnected' || error._tag === 'Unauthenticated') return lost(peer, operation)
  if (error._tag === 'ProtocolError')
    return failure(
      peer,
      'refused',
      `${peer.peerId} answered something this version cannot read: ${error.message}`,
      'Update NOTREcode on that machine, then plan again.',
    )
  const words = wordsIn(error)
  const said = words.message ?? words.reason
  return failure(
    peer,
    'refused',
    `${peer.peerId} declined ${operation}: ${said ?? error._tag}`,
    words.hint ?? 'That machine declined the call itself: fix what its refusal names there, then plan again.',
  )
}

const call = Effect.fn('maintenance channel call')(function* (request: {
  readonly peer: MaintenancePeer
  readonly operation: MaintenancePeerOperation
  readonly input: unknown
}): Effect.fn.Return<unknown, MaintenanceChannelFailure, Scope.Scope | Socket.WebSocketConstructor> {
  const peer = request.peer
  const endpoint = peer.endpoint
  if (endpoint === null)
    return yield* failure(peer, 'unreachable', `${peer.peerId} is enrolled without an address, so nothing was sent to it.`, enrolHint(peer))
  const secrets = yield* Effect.serviceOption(Secrets)
  if (Option.isNone(secrets))
    return yield* failure(
      peer,
      'refused',
      `this installation cannot resolve ${endpoint.tokenRef}: it runs without a secret store.`,
      'Provide a Secrets layer (the runtime does), or enroll that machine from an installation that has one.',
    )
  const token = yield* secrets.value
    .resolve(endpoint.tokenRef)
    .pipe(Effect.mapError(error => failure(peer, 'refused', `the token ${endpoint.tokenRef} is not set here: ${error.message}`, error.hint)))
  const input = yield* Schema.decodeUnknownEffect(Schema.Json)(request.input).pipe(
    Effect.mapError(() =>
      failure(peer, 'refused', `${request.operation} takes JSON; nothing was sent to ${peer.peerId}.`, 'Report this: the fleet builds its own payloads.'),
    ),
  )
  const client = yield* connect(endpoint.url, { token: Redacted.value(token), reconnect: Schedule.recurs(0), openTimeout: '5 seconds' }).pipe(
    Effect.mapError(error =>
      error._tag === 'Unauthenticated'
        ? failure(
            peer,
            'refused',
            `${peer.peerId} refused the token ${endpoint.tokenRef}: ${error.message}`,
            `Mint a token there (\`notre serve\` prints the one it accepts), store it as ${endpoint.tokenRef}, then enroll the machine again.`,
          )
        : failure(
            peer,
            'unreachable',
            `nothing answered at ${endpoint.url} for ${peer.peerId}: ${error.message}`,
            `Start \`notre serve\` on ${peer.peerId} at that address (or enroll the address it listens on now), then plan again: an offline machine is never updated through a shell fallback.`,
          ),
    ),
  )
  return yield* client.invokeById(request.operation, input).pipe(Effect.mapError(error => ofWire(peer, request.operation, error)))
})

/** The channel the fleet dispatches on: one authenticated call per request, then the connection closes. */
const makeTransportPeers = (): Effect.Effect<MaintenancePeersShape, never, Socket.WebSocketConstructor> =>
  Effect.map(Effect.service(Socket.WebSocketConstructor), websocket => ({
    invoke: request =>
      // One connection per call: a fleet is a handful of calls per machine, and a kept connection would hold a socket for
      // every enrolled machine in an installation that rarely updates anything.
      Effect.scoped(call(request)).pipe(Effect.provideService(Socket.WebSocketConstructor, websocket)),
  }))

/** Provided to the kernel, this makes every enrolled machine reachable instead of reporting it unreachable. */
export const transportMaintenancePeers: Layer.Layer<MaintenancePeers> = Layer.effect(MaintenancePeers, makeTransportPeers()).pipe(
  Layer.provide(Socket.layerWebSocketConstructorGlobal),
)
