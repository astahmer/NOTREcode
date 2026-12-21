import { contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import type { OperationDenied } from '@notrecode/kernel/errors'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { Effect, Option, Schema, Stream } from 'effect'
import { InvalidRecord, UnknownResource } from './errors.ts'
import type { PeerError } from './peer-contracts.ts'
import type { Json } from './redaction.ts'
import type { ForwardedThreadCall } from './remote-thread-contracts.ts'
import { ResourceIds } from './resources.ts'

/**
 * Multiplayer M49: the composer draft of a thread shared across installations lives on the installation hosting the
 * thread, and a person on another one edits it through their own server. Their page calls `drafts.*` here exactly as
 * for a local thread; each call is forwarded over the peer channel (`peers.thread.*`) and applied on the host as the
 * person's peer identity, under the grant the share carries: the host's draft is the only copy, its guards decide, and
 * the writer and caret it records are that peer identity. Selected by operation id: federation takes no dependency on
 * the drafts plugin, and an installation without it routes nothing.
 */

/**
 * `drafts.open` names the thread; the others name a draft this installation learned is hosted elsewhere. `drafts.append`
 * is how a message moved out of a queue (`agent.queue.transfer`) reaches an idle thread's composer, right after its open.
 */
export const draftThreadOperation = 'drafts.open'
export const draftKeyedOperations: ReadonlySet<string> = new Set([
  'drafts.get',
  'drafts.update',
  'drafts.append',
  'drafts.cursor',
  'drafts.claim',
  'drafts.watch',
])

/** Draft ids remembered as hosted elsewhere: one per shared thread a person here opened, far below this. */
const rememberedDrafts = 1_000

const OpenInput = Schema.Struct({ thread: Schema.String })
const decodeOpenInput = Schema.decodeUnknownOption(OpenInput)
const DraftKeyed = Schema.Struct({ draftId: Schema.String })
const decodeDraftKeyed = Schema.decodeUnknownOption(DraftKeyed)
/** A host answer carrying a draft's summary (`drafts.open`, `.get`, `.update`, `.append`, a watch `Snapshot`), read loosely. */
const CarriesDraft = Schema.Struct({ draft: Schema.Struct({ id: Schema.String, thread: Schema.NullOr(Schema.String) }) })
const decodeCarriesDraft = Schema.decodeUnknownOption(CarriesDraft)
const DraftNotFoundOnTheWire = Schema.Struct({ _tag: Schema.Literal('DraftNotFound') })
const decodeDraftNotFound = Schema.decodeUnknownOption(DraftNotFoundOnTheWire)
const JsonObject = Schema.Record(Schema.String, Schema.Json)
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject)

/**
 * A host answer in this installation's terms: the draft's thread is the shared resource id the caller knows the thread
 * by, never the host's own id, which names nothing here. Everything else is the host's answer as it sent it.
 */
export const inResourceTerms = (json: Json, resource: string): Json => {
  const carries = Option.getOrUndefined(decodeCarriesDraft(json))
  const fields = Option.getOrUndefined(decodeJsonObject(json))
  const draft = fields === undefined ? undefined : Option.getOrUndefined(decodeJsonObject(fields['draft']))
  if (carries === undefined || fields === undefined || draft === undefined) return json
  const local = ResourceIds.parse(resource)?.thread
  return carries.draft.thread === local ? { ...fields, draft: { ...draft, thread: resource } } : json
}

export interface DraftRouteOptions {
  readonly routeOf: (resource: string) => Effect.Effect<'local' | 'remote'>
  readonly callPeer: (call: ForwardedThreadCall) => Effect.Effect<Json, PeerError | OperationDenied, Kernel>
  readonly watchPeer: (call: ForwardedThreadCall) => Effect.Effect<Stream.Stream<Json, PeerError | OperationDenied, Kernel>, never, Kernel>
}

/** The routes for one installation: an around per draft operation, ahead of every local guard's impl. */
export const remoteDraftContributions = (options: DraftRouteOptions): ReadonlyArray<EachContribution> => {
  /**
   * Draft id → the shared thread resource it belongs to, learned from `drafts.open` answers only. Process-local: a page
   * reopens first. Every later `drafts.*` naming the id goes to that resource's host, so a mapping is the host's word
   * about which draft is its thread's composer, and a host must not be able to name any other: one that learned a draft
   * id of this installation (from a thread this installation shares with it) would otherwise capture every edit and
   * read of that draft here. `accepted` decides.
   */
  const hosted = new Map<string, string>()

  const remember = (id: string, resource: string) => {
    if (hosted.size >= rememberedDrafts) {
      const oldest = hosted.keys().next()
      if (oldest.done !== true) hosted.delete(oldest.value)
    }
    hosted.set(id, resource)
  }

  /**
   * Whether a `drafts.open` answer from the host of `resource` may map its draft id there: the draft must be that
   * thread's own (the thread this installation forwarded to that host), the id must not already be mapped to another
   * thread, and it must name no draft this installation holds. The last is asked as the caller, through the local
   * `drafts.get`: only "not found" proves the id is foreign; a draft the caller may not read, or a failed lookup, is
   * refused too, since an id that cannot be told apart is never handed to a host.
   */
  const accepted = (json: Json, resource: string): Effect.Effect<boolean, never, Kernel> =>
    Effect.gen(function* () {
      const draft = Option.getOrUndefined(decodeCarriesDraft(json))?.draft
      if (draft === undefined || draft.thread !== resource) return false
      const known = hosted.get(draft.id)
      if (known !== undefined) return known === resource
      const kernel = yield* Kernel
      const foreign = yield* kernel.invokeEncoded('drafts.get', { draftId: draft.id }).pipe(
        Effect.as(false),
        Effect.catch(error => Effect.succeed(error._tag === 'OperationFailed' && Option.isSome(decodeDraftNotFound(error.error)))),
      )
      if (foreign) remember(draft.id, resource)
      return foreign
    })

  /** A host answer that names a draft it may not: the open fails, and the page keeps a composer of its own. */
  const refusedAnswer = (operation: AnyOperation, input: unknown, resource: string) => {
    const decode = operation.error === undefined ? undefined : Schema.decodeUnknownOption(Schema.toCodecJson(operation.error))
    const typed = decode?.({
      _tag: 'DraftStorageFailure',
      message: `the installation hosting ${resource} answered ${operation.id} with a draft that is not that thread's composer, or that this installation already knows`,
      hint: 'the host may be misbehaving; ask its owner, and keep writing in the composer here meanwhile',
    })
    return typed === undefined || Option.isNone(typed)
      ? failureOf(
          operation,
          input,
        )(new InvalidRecord({ reason: `the host answered ${operation.id} with a draft it may not name`, hint: 'ask the owner of the host' }))
      : typed.value
  }

  /** The resource a call routes to, or undefined to run it here. */
  const resourceOf = (operation: string, input: unknown): Effect.Effect<string | undefined> =>
    Effect.gen(function* () {
      if (operation === draftThreadOperation) {
        const thread = Option.getOrUndefined(decodeOpenInput(input))?.thread
        return thread !== undefined && (yield* options.routeOf(thread)) === 'remote' ? thread : undefined
      }
      const draftId = Option.getOrUndefined(decodeDraftKeyed(input))?.draftId
      const resource = draftId === undefined ? undefined : hosted.get(draftId)
      return resource !== undefined && (yield* options.routeOf(resource)) === 'remote' ? resource : undefined
    })

  /**
   * A service never holds a peer key, so it cannot reach a draft hosted elsewhere: it reads the draft as absent here,
   * without a peer call. That is what a guard's own lookup needs (members on this installation reads "no draft here" and
   * lets the host decide, where the person's grant and the host's guards apply).
   */
  const absentForService = (operation: AnyOperation, input: unknown) =>
    Effect.gen(function* () {
      const invocation = yield* Effect.serviceOption(CurrentInvocation)
      if (Option.isNone(invocation) || invocation.value.participant.kind !== 'service') return undefined
      return failureOf(
        operation,
        input,
      )(
        new UnknownResource({
          resource: 'draft',
          reason: 'a service holds no key to read a draft hosted by another installation',
          hint: 'read it as a person the thread was shared with',
        }),
      )
    })

  /**
   * A peer failure as the draft operation's own error: the host's typed one when it sent one; `DraftNotFound` when this
   * caller holds no grant or key for the thread (a guard's lookup reads that as a draft it cannot see here, so the host
   * decides); a storage failure naming the host otherwise. A refusal stays the caller's own kernel error.
   */
  const failureOf = (operation: AnyOperation, input: unknown) => {
    const draftId = Option.getOrUndefined(decodeDraftKeyed(input))?.draftId
    const decode = operation.error === undefined ? undefined : Schema.decodeUnknownOption(Schema.toCodecJson(operation.error))
    const typed = (value: unknown): unknown => (decode === undefined ? undefined : Option.getOrUndefined(decode(value)))
    return (error: PeerError | OperationDenied): unknown => {
      if (error._tag === 'OperationDenied') return error
      const sent = error._tag === 'PeerCallFailed' ? typed(error.error) : undefined
      if (sent !== undefined) return sent
      const missing =
        error._tag === 'UnknownResource'
          ? typed({
              _tag: 'DraftNotFound',
              draftId: draftId ?? '',
              hint: `this draft is hosted by the installation that shares the thread (${error.reason}); open the thread as a person it was shared with`,
            })
          : undefined
      return (
        missing ??
        typed({
          _tag: 'DraftStorageFailure',
          message: `${operation.id} could not be answered by the installation hosting the thread (${error._tag})`,
          hint: 'check that the owner installation is running and shares this thread with you (`notre threads remote list`), then retry',
        }) ??
        error
      )
    }
  }

  const decodeOutput = (operation: AnyOperation, input: unknown) => {
    const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(operation.output))
    return (json: Json) =>
      decode(json).pipe(
        Effect.mapError(error =>
          failureOf(
            operation,
            input,
          )(
            new InvalidRecord({
              reason: `the host answered ${operation.id} with a value this installation cannot read: ${error.message}`,
              hint: 'both installations must run the same drafts contract; update the lagging one',
            }),
          ),
        ),
      )
  }

  const encodeInput = (operation: AnyOperation, input: unknown): Json => Schema.encodeSync(Schema.toCodecJson(operation.input))(input) as Json

  return [
    contributeEach({
      select: operation => operation.id === draftThreadOperation || draftKeyedOperations.has(operation.id),
      build: operation => {
        const call = (resource: string, input: unknown): ForwardedThreadCall => ({
          thread: resource,
          operation: operation.id,
          input: encodeInput(operation, input),
        })
        if (operation.kind === 'subscription')
          return {
            phase: 'around',
            name: `remote-${operation.id}`,
            band: 'outermost',
            wrap: next => input =>
              Stream.unwrap(
                Effect.gen(function* () {
                  const resource = yield* resourceOf(operation.id, input)
                  // The kernel hands a subscription's around a stream; `Next` covers both kinds.
                  if (resource === undefined) return next(input) as Stream.Stream<unknown, unknown, Kernel>
                  const absent = yield* absentForService(operation, input)
                  if (absent !== undefined) return Stream.fail(absent)
                  const stream = yield* options.watchPeer(call(resource, input))
                  return stream.pipe(
                    Stream.mapError(failureOf(operation, input)),
                    Stream.map(json => inResourceTerms(json, resource)),
                    Stream.mapEffect(decodeOutput(operation, input)),
                  )
                }),
              ),
          }
        return {
          phase: 'around',
          name: `remote-${operation.id}`,
          band: 'outermost',
          wrap: next => input =>
            Effect.gen(function* () {
              const resource = yield* resourceOf(operation.id, input)
              if (resource === undefined) return yield* next(input) as Effect.Effect<unknown, unknown, Kernel>
              const absent = yield* absentForService(operation, input)
              if (absent !== undefined) return yield* Effect.fail(absent)
              const answer = yield* options.callPeer(call(resource, input)).pipe(Effect.mapError(failureOf(operation, input)))
              const json = inResourceTerms(answer, resource)
              // Only an open maps a draft id; the other answers are about a draft already mapped and teach nothing.
              if (operation.id === draftThreadOperation && !(yield* accepted(json, resource)))
                return yield* Effect.fail(refusedAnswer(operation, input, resource))
              return yield* decodeOutput(operation, input)(json)
            }),
        }
      },
    }),
  ]
}
