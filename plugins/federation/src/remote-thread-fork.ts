import { type Contribution, contribute } from '@notrecode/kernel/contribution'
import { type InvokeError, OperationDenied, type WireError } from '@notrecode/kernel/errors'
import { Participants, CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { ContentHash } from '@notrecode/kernel/hash'
import { Thread, ThreadNotFound, ThreadsStorageFailure, threadsFork } from '@notrecode/threads/contracts'
import { ForkIdentity } from '@notrecode/threads/portable'
import { Clock, Effect, Match, Option, Schema, Semaphore } from 'effect'
import { FederatedRequest, Invitation, capabilitiesAccept, capabilitiesGrant } from './contracts.ts'
import { InvalidRecord, PeerCallFailed, UnknownResource } from './errors.ts'
import type { KeyIdentities, KeyIdentity } from '@notrecode/runtime-contracts/key-identity'
import { PeerClient } from './peer-client.ts'
import { PeerError, allowPeerOperations, type PeerOperation } from './peer-contracts.ts'
import type { Json } from './redaction.ts'
import { Records } from './records.ts'
import type { FederationDeps } from './remote.ts'
import { ResourceId, ResourceIds } from './resources.ts'
import { OwnWork } from './sharing.ts'
import type { FederationStore } from './store.ts'

/** What a caller forwards to the installation hosting the thread: the fork request, as the local operation would take it. */
const ForwardedForkCall = Schema.Struct({ thread: ResourceId, operation: Schema.Literal('threads.fork'), input: Schema.Json })
type ForwardedForkCall = typeof ForwardedForkCall.Type

/**
 * Forking a shared thread where it lives: the fork is made by the installation that hosts the thread, and the caller is
 * handed an invitation to the new child it may read and watch. The private verb, never aliased to `messages.list` or
 * `peers.thread.manage`: a participant allowed to read a thread is not allowed to copy it, and one allowed to fork it is
 * not allowed to rename or delete what it made.
 */
export const peersThreadFork = defineOperation({
  id: 'peers.thread.fork',
  kind: 'mutation',
  description:
    'Forks a shared thread on the installation hosting it (threads.fork), for the calling participant only, and returns the owner-signed invitation to the fork it created — read and watch on the fork, nothing on the parent. The same requestId is answered with the same fork and the same grant. Internal: another installation calls it, and it needs its own grant (peers.thread.fork) on the exact source thread, which sharing a thread does not include. Runs only when a participant of another installation asked.',
  input: ForwardedForkCall,
  output: Schema.Json,
  error: PeerError,
})

/** What the host answers: the qualified child, its thread row, and the invitation the caller accepts before using it. */
const ForkAnswer = Schema.Struct({ child: ResourceId, thread: Schema.Json, invitation: Schema.Json })
type ForkAnswer = typeof ForkAnswer.Type

/** The grant verb alone: no `requires`, so a `messages.list` share never becomes the right to copy a thread. */
const forkPeerOperations: ReadonlyArray<PeerOperation> = [{ operation: peersThreadFork.id, resourceKind: 'thread', resourceField: 'thread' }]

/** What the child carries for the requester: the two reads, and no right over its parent or over its own lifecycle. */
const childOperations = ['messages.list', 'messages.watch'] as const

/** How long a child grant lives at most; it is further cut to what is left of the parent's fork grant. */
const childGrantTtlMs = 60 * 60 * 1_000

const requestIdPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const encodeInput = <I>(codec: Schema.Codec<I, unknown>, input: I): Json => Schema.encodeSync(Schema.toCodecJson(codec))(input)
const decodeAnswer = <A>(codec: Schema.Codec<A, unknown>, json: Json): Effect.Effect<A, string> =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(codec))(json).pipe(Effect.mapError(error => error.message))

/** A stable JSON form of a thread row, so one shape crosses the wire in both directions. */
const encodeThread = (thread: Thread): Json => Schema.encodeSync(Schema.toCodecJson(Thread))(thread)

/** FNV-1a in base36: short, stable across processes, and inside the id alphabet a thread id allows. */
const tupleHash = (value: string): string => ContentHash.of(value).toString(36)

/**
 * The child a fork request names: derived from the authenticated grantee, the exact source resource, the cut and the
 * request id, so the same request lands on the same row and two requesters never share one. Only the checked host route
 * computes this, and it hands it to the local fork in process: an input id would let a caller pick the row.
 */
const childThreadIdOf = (options: {
  readonly grantee: string
  readonly source: string
  readonly atSeq: number | undefined
  readonly requestId: string
}): string => `fork-${options.requestId}-${options.atSeq ?? 'all'}-${tupleHash(`${options.grantee}\n${options.source}\n${options.atSeq ?? 'all'}`)}`

/** The local fork call this host makes: the source, its cut when one was asked for, and the request it answers. */
const forkRequest = (request: { readonly thread: string; readonly atSeq: number | undefined; readonly requestId: string }) =>
  request.atSeq === undefined
    ? { threadId: request.thread, requestId: request.requestId }
    : { threadId: request.thread, requestId: request.requestId, atSeq: request.atSeq }

/**
 * The read a caller may make on the child it forked, projected into the caller's terms: the child's id is the shared
 * resource id, and its provenance points at the source the caller named, never at a host-local row.
 */
const sharedChildThread = (thread: Thread, child: string, source: string): Thread => ({
  ...thread,
  id: child,
  forkedFrom: thread.forkedFrom === null ? null : { threadId: source, seq: thread.forkedFrom.seq },
})

const describePeerError = (error: PeerError): string =>
  Match.valueTags(error, {
    HostUnreachable: failure => `the host ${failure.url} could not be reached (${failure.reason})`,
    PeerCallFailed: failure => `${failure.operation} failed on ${failure.host}`,
    FederationStorageFailure: failure => `${failure._tag}: ${failure.message}`,
    UnknownResource: failure => `${failure._tag}: ${failure.reason}`,
    InvalidRecord: failure => `${failure._tag}: ${failure.reason}`,
  })

export interface ThreadForkOptions {
  readonly self: KeyIdentity
  readonly store: FederationStore
  readonly identities: KeyIdentities['Service']
  readonly deps: FederationDeps
}

/**
 * Sharing a fork: a participant holding the fork verb on a shared thread asks the installation that hosts it for a
 * child; the host cuts the thread there, keeps the child, and hands back an invitation the caller accepts before it can
 * read a single message of it. Neither end hands out the parent's rights: the child is its own resource, granted to the
 * exact requester for `messages.list` and `messages.watch` until no later than the fork grant itself.
 *
 * The host finds its own record of the request first, so a retry — even one that arrived while the first was still
 * running — is answered with the child and the grant it already made rather than a second copy of the messages.
 */
export const remoteThreadFork = (options: ThreadForkOptions): ReadonlyArray<Contribution> => {
  const { self, store, identities, deps } = options

  /** One fork at a time per installation: the check for a recorded child and the fork that follows are one unit. */
  const permits = Semaphore.makeUnsafe(1)

  const failedWire =
    (operation: string) =>
    (error: WireError): PeerError | InvokeError =>
      error._tag === 'OperationFailed'
        ? new PeerCallFailed({
            operation,
            host: self.did,
            error: error.error,
            hint: `${operation} failed on the installation hosting the thread; the error names the reason`,
          })
        : error

  /** The resource's owner and thread id, once this installation is the one hosting it. */
  const hostedThread = (resource: string) =>
    Effect.gen(function* () {
      const parsed = ResourceIds.parse(resource)
      if (parsed === undefined) {
        return yield* new InvalidRecord({
          reason: `the routed fork names ${resource}, which is not an owner-keyed thread id`,
          hint: 'fork a shared thread with the notre://<owner>/thread/<id> id from an accepted invitation',
        })
      }
      const known = yield* store.hostRecord(resource).pipe(Effect.orElseSucceed(() => undefined))
      const hostedHere = known === undefined ? parsed.owner === self.did : known.record.installation === self.did
      if (!hostedHere) {
        return yield* new UnknownResource({
          resource,
          reason: 'the thread is hosted elsewhere',
          hint: 'retry so the other installation follows the owner-signed redirect',
        })
      }

      return parsed
    })

  /**
   * The live fork grant this installation issued to that participant on that exact source: not revoked, signed by the
   * owner key, still inside its lifetime and naming this verb. A grant this installation did not sign is no authority
   * here, so the retry is authorized anew instead of trusting the first call.
   */
  const liveForkGrant = (request: { readonly source: string; readonly grantee: string }) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      const issued = yield* store.issued({ grantee: request.grantee })
      for (const record of issued) {
        if (record.revoked || record.signed.capability.resource !== request.source) continue
        if (!record.signed.capability.operations.includes(peersThreadFork.id)) continue
        const denial = yield* Records.capabilityDenial({
          identities,
          signed: record.signed,
          resource: request.source,
          grantee: request.grantee,
          operation: peersThreadFork.id,
          now: at,
        })
        if (denial === undefined) return record
      }

      return undefined
    })

  /** The child's grant already recorded for this requester, rebuilt as the invitation the first call answered with. */
  const recordedInvitation = (request: { readonly child: string; readonly grantee: string }) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      const issued = yield* store.issued({ grantee: request.grantee })
      const known = issued.find(
        record =>
          !record.revoked &&
          record.signed.capability.resource === request.child &&
          record.signed.capability.expiresAt > at &&
          childOperations.every(operation => record.signed.capability.operations.includes(operation)),
      )
      if (known === undefined) return undefined
      const host = yield* store.hostRecord(request.child)
      if (host === undefined) return undefined
      const decoded = yield* Effect.option(Schema.decodeUnknownEffect(Schema.toCodecJson(Invitation))({ capability: known.signed, host }))

      return Option.getOrUndefined(decoded)
    })

  /** The host's answer to one fork request: the child, or the child and grant this exact request already produced. */
  const forkHost = Effect.fn('federation thread fork host')(function* (call: ForwardedForkCall) {
    const kernel = yield* Kernel
    const invocation = yield* CurrentInvocation
    const parsed = yield* hostedThread(call.thread)
    const fields = decodeFields(call.input)
    if (Option.isNone(fields)) {
      return yield* new InvalidRecord({
        reason: `the input of ${call.operation} is not a JSON object`,
        hint: `call ${call.operation} with an object input; the app other installations call sends the caller's encoded input`,
      })
    }
    const requestId = fields.value.requestId
    if (typeof requestId !== 'string' || !requestIdPattern.test(requestId)) {
      return yield* new InvalidRecord({
        reason: `${call.operation} names no requestId this host can bind the fork to`,
        hint: 'retry the fork with the requestId of your request; the host answers the same requestId with the same fork and never issues a second grant for it',
      })
    }
    const rawAtSeq = fields.value.atSeq
    const atSeq = typeof rawAtSeq === 'number' ? rawAtSeq : undefined
    // The source is authorized again on every delivery, including a retry of a request that already landed.
    const grant = yield* liveForkGrant({ source: call.thread, grantee: invocation.participant.id })
    if (grant === undefined) {
      return yield* new OperationDenied({
        operationId: peersThreadFork.id,
        reason: `this participant holds no live ${peersThreadFork.id} grant on ${call.thread}`,
        by: 'federation/fork',
        hint: `only the owner allows forking a thread; ask it for a ${peersThreadFork.id} grant on this thread, then retry`,
      })
    }
    const childId = childThreadIdOf({ grantee: invocation.participant.id, source: call.thread, atSeq, requestId })
    const child = ResourceIds.of({ owner: parsed.owner, thread: childId })
    const landed = Effect.gen(function* () {
      const recorded = yield* recordedInvitation({ child, grantee: invocation.participant.id })
      const thread = yield* OwnWork.of(
        // The child id is supplied here, in process, by the route that authorized the request: the input cannot name it.
        kernel
          .invokeEncoded(threadsFork.id, forkRequest({ thread: parsed.thread, atSeq, requestId }))
          .pipe(Effect.provideService(ForkIdentity, { requestId, threadId: childId }), Effect.mapError(failedWire(threadsFork.id))),
      )
      const childThread = yield* decodeAnswer(Thread, thread).pipe(
        Effect.mapError(
          (message: string) =>
            new InvalidRecord({
              reason: `the fork of ${call.thread} did not answer with a readable thread: ${message}`,
              hint: 'both plugins of the same installation must run the same @notrecode/threads contract; update it and retry',
            }),
        ),
      )
      if (recorded !== undefined) return { child, thread: sharedChildThread(childThread, child, call.thread), invitation: recorded }
      // The child never outlives the right that produced it: at most an hour, at most what the fork grant has left, and
      // a second under it, because the grant adds the milliseconds between the reads of this clock.
      const remaining = grant.signed.capability.expiresAt - (yield* Clock.currentTimeMillis)
      const invitation = yield* Participants.asPartOf('federation')(
        kernel.invoke(capabilitiesGrant, {
          resource: child,
          grantee: invocation.participant.id,
          operations: [...childOperations],
          ttlMs: Math.max(1_000, Math.min(remaining - 1_000, childGrantTtlMs)),
        }),
      )

      return { child, thread: sharedChildThread(childThread, child, call.thread), invitation }
    })
    const answer = yield* permits.withPermit(landed)

    return Schema.encodeSync(Schema.toCodecJson(ForkAnswer))({
      child: answer.child,
      thread: encodeThread(answer.thread),
      invitation: Schema.encodeSync(Schema.toCodecJson(Invitation))(answer.invitation),
    })
  })

  /** `remote` when the thread is owner-keyed, no peer request is in flight and its host record names another installation. */
  const routeOf = (resource: string): Effect.Effect<'local' | 'remote'> =>
    Effect.gen(function* () {
      if (ResourceIds.parse(resource) === undefined) return 'local' as const
      // A peer's own request is answered here: routing it back out would loop.
      if (Option.isSome(yield* Effect.serviceOption(FederatedRequest))) return 'local' as const
      const known = yield* store.hostRecord(resource).pipe(Effect.orElseSucceed(() => undefined))

      if (known !== undefined) return known.record.installation === self.did ? ('local' as const) : ('remote' as const)
      return ResourceIds.ownerOf(resource) === self.did ? ('local' as const) : ('remote' as const)
    })

  /** The host's own error, unwrapped from the peer envelopes it travelled in, or a thread failure naming the host. */
  const forkFailure = (error: PeerError | OperationDenied): ThreadNotFound | ThreadsStorageFailure | OperationDenied => {
    if (error._tag === 'OperationDenied') return error
    const payload = error._tag === 'PeerCallFailed' ? error.error : undefined
    const hostAnswer = payload === undefined ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(Schema.toCodecJson(ThreadNotFound))(payload))
    if (hostAnswer !== undefined) return hostAnswer
    return new ThreadsStorageFailure({
      message: `threads.fork could not be answered by the installation hosting the thread: ${describePeerError(error)}`,
      hint: 'check that the owner installation is running and that it granted you the fork verb on this thread (`notre shares list` there), then retry',
    })
  }

  return [
    contribute(peersThreadFork).impl({ name: 'fork', strength: 'default', run: forkHost }),
    allowPeerOperations({ name: 'fork', entries: forkPeerOperations }),

    contribute(threadsFork).around({
      name: 'remote-threads.fork',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          if ((yield* routeOf(input.threadId)) !== 'remote') return yield* next(input)
          const kernel = yield* Kernel
          const invocation: Invocation = yield* CurrentInvocation
          // The request is named here, once: retrying the same call is answered with the same fork instead of a copy.
          const requestId = input.requestId ?? (yield* deps.random.uuidV4())
          const answer = yield* PeerClient.call(deps, {
            resource: input.threadId,
            operation: peersThreadFork.id,
            input: { thread: input.threadId, operation: threadsFork.id, input: encodeInput(threadsFork.input, { ...input, requestId }) },
            participant: invocation.participant,
            correlationId: invocation.correlationId,
          }).pipe(Effect.mapError(forkFailure))
          const decoded = yield* decodeAnswer(ForkAnswer, answer).pipe(
            Effect.mapError(
              (message: string) =>
                new ThreadsStorageFailure({
                  message: `the installation hosting the thread answered threads.fork with a value this installation cannot read: ${message}`,
                  hint: 'both installations must run the same federation and threads contracts; update the lagging one and retry',
                }),
            ),
          )
          const invitation = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(Invitation))(decoded.invitation).pipe(
            Effect.mapError(
              () =>
                new ThreadsStorageFailure({
                  message: 'the invitation to the new fork does not decode',
                  hint: 'both installations must run the same federation contract; update the lagging one and retry',
                }),
            ),
          )
          // Accept before returning: the caller reads the child it was handed, it never assumes the grant landed.
          yield* kernel.invoke(capabilitiesAccept, invitation).pipe(
            Effect.mapError(
              error =>
                new ThreadsStorageFailure({
                  message: `the invitation to the new fork could not be accepted: ${error._tag}${'reason' in error ? `: ${error.reason}` : ''}`,
                  hint: 'retry the fork with the same requestId; the host answers it with the grant it already recorded',
                }),
            ),
          )
          return yield* decodeAnswer(Thread, decoded.thread).pipe(
            Effect.mapError(
              (message: string) =>
                new ThreadsStorageFailure({
                  message: `the fork the host made does not decode: ${message}`,
                  hint: 'both installations must run the same @notrecode/threads contract; update the lagging one and retry',
                }),
            ),
          )
        }),
    }),
  ]
}
