import { contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import type { OperationDenied } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { Effect, Option, Schema, Stream } from 'effect'
import { InvalidRecord } from './errors.ts'
import type { PeerError } from './peer-contracts.ts'
import type { Json } from './redaction.ts'
import type { ForwardedThreadCall } from './remote-thread-contracts.ts'
import { ResourceIds } from './resources.ts'

/**
 * Multiplayer M49: the shared composer binds once two people watch the thread, so people co-editing the draft of a thread
 * shared across installations must see each other where the draft lives. A person whose share lets them write there
 * keeps their tab's lease on the installation hosting the thread and follows that installation's view of who is
 * there, and types there; everyone else (a share that only reads, an agent, a service) keeps the lease here, as before. Selected by
 * operation id: federation takes no dependency on the presence plugin, and an installation without it routes nothing.
 */

/** The heartbeat a tab keeps its lease with; on the host it never presents nor takes over (a peer only edits). */
export const presenceWatchOperation = 'presence.watch'
/**
 * What a co-editor's tab writes on the host (`peers.thread.act`, the send grant): the lease it keeps and ends, and its
 * typing, so the host's people see the typing line where the draft lives rather than nobody seeing it.
 */
export const presenceLeaseOperations: ReadonlySet<string> = new Set([presenceWatchOperation, 'presence.leave', 'presence.typing'])
/** The caller's own presence choices, read here before a lease or a keystroke leaves for the host (M75). */
const presenceVisibilityOperation = 'presence.visibility'
/** The view a co-editor's tab follows on the host (`peers.thread.watch`). */
export const presenceFollowOperation = 'presence.changed'
export const presenceThreadOperations: ReadonlySet<string> = new Set([...presenceLeaseOperations, presenceFollowOperation])

const ThreadInput = Schema.Struct({ thread: Schema.String })
const decodeThreadInput = Schema.decodeUnknownOption(ThreadInput)
const decodeStatus = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.String }))
const JsonObject = Schema.Record(Schema.String, Schema.Json)
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject)

/** A host presence answer in this installation's terms: the thread is the resource id, never the host's own id. */
const presenceInResourceTerms = (json: Json, resource: string): Json => {
  const fields = Option.getOrUndefined(decodeJsonObject(json))
  if (fields === undefined || fields['thread'] !== ResourceIds.parse(resource)?.thread) return json
  return { ...fields, thread: resource }
}

export interface PresenceRouteOptions {
  readonly routeOf: (resource: string) => Effect.Effect<'local' | 'remote'>
  /** Whether the caller holds a share of the thread that lets them write in it and follow it live. */
  readonly coEditor: (resource: string) => Effect.Effect<boolean, never, Kernel>
  readonly callPeer: (call: ForwardedThreadCall) => Effect.Effect<Json, PeerError | OperationDenied, Kernel>
  readonly watchPeer: (call: ForwardedThreadCall) => Effect.Effect<Stream.Stream<Json, PeerError | OperationDenied, Kernel>, never, Kernel>
}

/** The routes for one installation: an around per presence operation of a thread, ahead of the local plugin's impl. */
export const remotePresenceContributions = (options: PresenceRouteOptions): ReadonlyArray<EachContribution> => {
  /** The resource a call naming `thread` routes to, or undefined to keep it here. */
  const resourceOf = (thread: string | undefined): Effect.Effect<string | undefined, never, Kernel> =>
    Effect.gen(function* () {
      if (thread === undefined || (yield* options.routeOf(thread)) !== 'remote') return undefined

      return (yield* options.coEditor(thread)) ? thread : undefined
    })

  /**
   * Whether the caller chose Invisible here (M75): the host never learns this installation's choices, so each forwarded
   * heartbeat carries it as a lease shown to its holder only, and a keystroke goes as a stop. A presence that cannot say
   * reads as Invisible: hiding someone by mistake costs less than showing someone who asked not to be seen. An older
   * presence without a status reads as visible, as it always did.
   */
  const invisibleHere = Effect.gen(function* () {
    const kernel = yield* Kernel
    return yield* kernel.invokeEncoded(presenceVisibilityOperation, {}).pipe(
      Effect.map(answer => Option.getOrUndefined(decodeStatus(answer))?.status === 'invisible'),
      Effect.catch(() => Effect.succeed(true)),
    )
  })

  /** What leaves for the host: an Invisible person's lease marked so, and its typing as never started. */
  const forwardedInput = <I>(operation: AnyOperation, input: I): Effect.Effect<I, never, Kernel> =>
    operation.id !== presenceWatchOperation && operation.id !== 'presence.typing'
      ? Effect.succeed(input)
      : Effect.map(invisibleHere, invisible => {
          if (!invisible || typeof input !== 'object' || input === null) return input
          return operation.id === presenceWatchOperation ? { ...input, invisible: true } : { ...input, typing: false }
        })

  /**
   * A peer failure as the presence operation's own error: the host's typed one when it sent one, a storage failure
   * naming the host otherwise. A refusal stays the caller's own kernel error.
   */
  const failureOf = (operation: AnyOperation) => {
    const decode = operation.error === undefined ? undefined : Schema.decodeUnknownOption(Schema.toCodecJson(operation.error))
    const typed = (value: Json) => (decode === undefined ? undefined : Option.getOrUndefined(decode(value)))
    return (error: PeerError | OperationDenied) => {
      if (error._tag === 'OperationDenied') return error
      const sent = error._tag === 'PeerCallFailed' ? typed(error.error) : undefined
      return (
        sent ??
        typed({
          _tag: 'PresenceStorageFailure',
          message: `${operation.id} could not be answered by the installation hosting the thread (${error._tag})`,
          hint: 'check that the owner installation is running and shares this thread with you (`notre threads remote list`), then retry',
        }) ??
        error
      )
    }
  }

  const decodeOutput = (operation: AnyOperation) => {
    const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(operation.output))
    return (json: Json) =>
      decode(json).pipe(
        Effect.mapError(error =>
          failureOf(operation)(
            new InvalidRecord({
              reason: `the host answered ${operation.id} with a value this installation cannot read: ${error.message}`,
              hint: 'both installations must run the same presence contract; update the lagging one',
            }),
          ),
        ),
      )
  }

  /** The call's input as it travels, encoded only once the call is known to leave for the host. */
  const encoderOf = (operation: AnyOperation) => Schema.encodeSync(Schema.toCodecJson(operation.input))

  return [
    contributeEach({
      select: operation => presenceThreadOperations.has(operation.id),
      build: operation => {
        const call = (resource: string, input: Json): ForwardedThreadCall => ({ thread: resource, operation: operation.id, input })
        if (operation.kind === 'subscription')
          return {
            phase: 'around',
            name: `remote-${operation.id}`,
            band: 'outermost',
            wrap: next => input =>
              Stream.unwrap(
                Effect.gen(function* () {
                  // SAFETY: the kernel hands a subscription's around a stream; `Next` covers both kinds.
                  const local = () => next(input) as Stream.Stream<unknown, unknown, Kernel>
                  const resource = yield* resourceOf(Option.getOrUndefined(decodeThreadInput(input))?.thread)
                  if (resource === undefined) return local()
                  const stream = yield* options.watchPeer(call(resource, encoderOf(operation)(input)))

                  return stream.pipe(
                    Stream.mapError(failureOf(operation)),
                    Stream.map(json => presenceInResourceTerms(json, resource)),
                    Stream.mapEffect(decodeOutput(operation)),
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
              // SAFETY: every presence operation but a subscription is unary, so the kernel hands its around an effect.
              const local = () => next(input) as Effect.Effect<unknown, unknown, Kernel>
              const resource = yield* resourceOf(Option.getOrUndefined(decodeThreadInput(input))?.thread)
              if (resource === undefined) return yield* local()
              const forwarded = yield* forwardedInput(operation, input)
              const answer = yield* options.callPeer(call(resource, encoderOf(operation)(forwarded))).pipe(Effect.mapError(failureOf(operation)))
              return yield* decodeOutput(operation)(presenceInResourceTerms(answer, resource))
            }),
        }
      },
    }),
  ]
}
