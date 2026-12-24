import { type InvokeError, OperationDenied, WireError } from '@notrecode/kernel/errors'
import { type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import {
  type Message,
  type MessagesEvent,
  ThreadArchived,
  ThreadNotFound,
  ThreadsStorageFailure,
  messagesList,
  messagesSend,
  messagesWatch,
} from '@notrecode/threads/contracts'
import { Clock, Data, Effect, Match, Option, Queue, Ref, Schema, Stream, type Cause } from 'effect'
import { SecureRandom } from 'effect/crypto'
import { HttpClient, HttpClientRequest } from 'effect/http'
import {
  type FederatedOperationId,
  type FederationError,
  FederationStorageFailure,
  type HostRecord,
  type SignedHostRecord,
  resourcesAnnounce,
} from './contracts.ts'
import type { KeyIdentity } from './identity.ts'
import { PeerClient } from './peer-client.ts'
import type { Json, Redactor } from './redaction.ts'
import type { FederationStore } from './store.ts'
import { ResourceIds } from './resources.ts'
import { Redirect, RequestWire, StreamLine } from './wire.ts'

const maxMoveHops = 3

export interface FederationDeps {
  readonly store: FederationStore
  readonly identity: KeyIdentity
  readonly client: HttpClient.HttpClient
  readonly random: SecureRandom.SecureRandom['Service']
  readonly redactor: Redactor
}

type RemoteError = ThreadNotFound | ThreadArchived | ThreadsStorageFailure | InvokeError

/** `messages.list` and `messages.watch` cannot fail with `ThreadArchived`; narrowing here keeps the forwarded ops honest. */
const toReadError = (error: RemoteError): ThreadNotFound | ThreadsStorageFailure | InvokeError =>
  Match.value(error).pipe(
    Match.tag(
      'ThreadArchived',
      archived =>
        new ThreadsStorageFailure({
          message: `the host reported an archived thread while reading it: ${archived.hint}`,
          hint: 'unarchive the thread on the host, then retry',
        }),
    ),
    Match.orElse(other => other),
  )

const decodeRedirect = Schema.decodeUnknownOption(Redirect)
const decodeWireError = Schema.decodeUnknownOption(WireError)
const decodeStreamLine = Schema.decodeUnknownEffect(Schema.fromJsonString(StreamLine))
const decodeDomainError = Schema.decodeUnknownOption(Schema.toCodecJson(Schema.Union([ThreadNotFound, ThreadArchived, ThreadsStorageFailure])))
const encodeSendInput = Schema.encodeSync(Schema.toCodecJson(messagesSend.input))
const encodeListInput = Schema.encodeSync(Schema.toCodecJson(messagesList.input))

/** A host's answer body as JSON: the one place the wire's body becomes the `Json` every decoder here reads. */
const asAnswer = (body: unknown): Json => Option.getOrElse(Schema.decodeUnknownOption(Schema.Json)(body), () => null)
const encodeWatchInput = Schema.encodeSync(Schema.toCodecJson(messagesWatch.input))
const decodeMessage = Schema.decodeUnknownEffect(Schema.toCodecJson(messagesSend.output))
const decodePage = Schema.decodeUnknownEffect(Schema.toCodecJson(messagesList.output))
const decodeWatchEvent = Schema.decodeUnknownEffect(Schema.toCodecJson(messagesWatch.output))

/**
 * An agent (`agent:default`) signs as the did of the key created for it, so the host records that did. Reading the
 * thread back, this installation shows its own agents under their local ids again: an agent loop running here for a
 * remote thread recognises its own messages. The host's own agents write under their bare handle there, which here
 * would name this installation's agent of the same handle: they read as their identity, `agent:<handle>@<host did>`
 * (M54), so their face, name and follow are the host's agent's.
 */
export const localAuthors = Effect.fn('local authors')(function* (
  deps: FederationDeps,
  messages: ReadonlyArray<Message>,
): Effect.fn.Return<ReadonlyArray<Message>> {
  const hosts = new Map<string, string | undefined>()
  const hostOf = (thread: string) =>
    Effect.gen(function* () {
      if (!hosts.has(thread)) {
        const known = yield* deps.store.hostRecord(thread).pipe(Effect.orElseSucceed(() => undefined))
        hosts.set(thread, known?.record.installation ?? ResourceIds.ownerOf(thread))
      }

      return hosts.get(thread)
    })
  const identified = (message: Message) =>
    Effect.gen(function* () {
      const id = message.author.id
      if (message.author.kind !== 'agent' || !id.startsWith('agent:') || id.includes('@')) return message
      const host = yield* hostOf(message.thread)

      return host === undefined ? message : { ...message, author: { ...message.author, id: `${id}@${host}` } }
    })
  const names = new Map<string, string | undefined>()
  const localOf = (did: string) =>
    Effect.gen(function* () {
      if (!did.startsWith('did:key:')) return did
      if (!names.has(did)) names.set(did, yield* deps.store.nameByDid(did).pipe(Effect.orElseSucceed(() => undefined)))

      const name = names.get(did)
      // Only agent keys: a human acting as a did keeps the did, which is its id everywhere.
      return name?.startsWith('participant:agent:') === true ? name.slice('participant:'.length) : did
    })
  return yield* Effect.forEach(messages, message =>
    message.author.id.startsWith('agent:')
      ? identified(message)
      : Effect.map(localOf(message.author.id), id => (id === message.author.id ? message : { ...message, author: { ...message.author, id } })),
  )
})

/** The host stores the thread under its local id; the caller wrote a resource id, so the answer names the resource. */
const withResource =
  (resource: string) =>
  (message: Message): Message => ({ ...message, thread: resource })

const resourceEvent =
  (resource: string) =>
  (event: MessagesEvent): MessagesEvent =>
    event._tag === 'Snapshot'
      ? { ...event, thread: resource, messages: event.messages.map(withResource(resource)) }
      : { _tag: 'Delta', message: withResource(resource)(event.message), cursor: event.cursor }

const protocolFailure = (operationId: string, detail: string) =>
  new ThreadsStorageFailure({
    message: `the host answered ${operationId} with a value this client cannot decode: ${detail}`,
    hint: 'both installations must run the same @notrecode/threads contract; update the lagging installation and retry',
  })

const unreachable = (target: string) => (cause: { readonly message: string }) =>
  new FederationStorageFailure({
    message: `request to ${target} failed: ${cause.message}`,
    hint: 'check that the host is running at the address in its owner-signed host record and that the network allows the call, then retry',
  })

/** A remote failure as the local caller would have seen it: the operation's own error, or the kernel error tagged with the host. */
const failWire = Effect.fn('fail wire')(function* (error: WireError, host: string): Effect.fn.Return<never, RemoteError> {
  if (error._tag === 'OperationFailed') {
    const decoded = decodeDomainError(error.error)
    if (Option.isSome(decoded)) return yield* Effect.fail(decoded.value)
    return yield* protocolFailure(error.operationId, `undecodable domain error ${JSON.stringify(error.error)}`)
  }
  if (error._tag === 'OperationDenied')
    return yield* new OperationDenied({ operationId: error.operationId, reason: error.reason, by: `${host}:${error.by}`, hint: error.hint })
  return yield* Effect.fail(error)
})

const toRemoteError = (error: FederationError | InvokeError): RemoteError =>
  Match.value(error).pipe(
    Match.tag('UnknownResource', unknown => new ThreadNotFound({ thread: unknown.resource, hint: unknown.hint })),
    Match.tag(
      'HostUnreachable',
      unreachable => new ThreadsStorageFailure({ message: `the host ${unreachable.url} could not be reached: ${unreachable.reason}`, hint: unreachable.hint }),
    ),
    Match.tag('InvalidRecord', invalid => new ThreadsStorageFailure({ message: `a federation record was rejected: ${invalid.reason}`, hint: invalid.hint })),
    Match.tag('FederationStorageFailure', failure => new ThreadsStorageFailure({ message: failure.message, hint: failure.hint })),
    Match.orElse((other): RemoteError => other),
  )

const knownHost = (deps: FederationDeps, resource: string): Effect.Effect<SignedHostRecord, RemoteError> =>
  deps.store.hostRecord(resource).pipe(
    Effect.mapError(toRemoteError),
    Effect.flatMap(record =>
      record === undefined
        ? Effect.fail(
            new ThreadNotFound({
              thread: resource,
              hint: 'no known host for this resource; ask its owner for an invitation and accept it here first',
            }),
          )
        : Effect.succeed(record),
    ),
  )

const request = (deps: FederationDeps, options: { readonly host: HostRecord; readonly path: string; readonly body: unknown }) => {
  const url = `${options.host.url}${options.path}`
  return deps.client
    .execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(options.body)))
    .pipe(Effect.mapError(unreachable(url)), Effect.withSpan('federation request', { attributes: { path: options.path, host: options.host.installation } }))
}

const signedRequest = Effect.fn('signed request')(function* (
  deps: FederationDeps,
  options: {
    readonly operation: FederatedOperationId
    readonly encodedInput: Json
    readonly resource: string
    readonly host: HostRecord
    readonly participant: Participant
    readonly correlationId: string
  },
): Effect.fn.Return<{ readonly payload: unknown; readonly signature: string }, OperationDenied | FederationStorageFailure> {
  const signer = yield* PeerClient.resolveSigner(deps, options.participant)
  if (signer === undefined) {
    return yield* new OperationDenied({
      operationId: options.operation,
      reason: `participant ${options.participant.id} holds no key on this installation`,
      by: 'federation',
      hint: `Create an identity key on this installation (identities.ensure { name: "${options.participant.id}" }) and act as it.`,
    })
  }
  const capability = yield* deps.store.heldCapability({ resource: options.resource, grantee: signer.key.did })
  if (capability === undefined) {
    return yield* new OperationDenied({
      operationId: options.operation,
      reason: `no capability for ${options.resource}`,
      by: 'federation',
      hint: `Ask the owner of ${options.resource} for an invitation and accept it here.`,
    })
  }
  const payload = RequestWire.encode({
    operation: options.operation,
    input: deps.redactor.json(options.encodedInput),
    participant: signer.wire,
    capability,
    audience: options.host.installation,
    correlationId: options.correlationId,
    nonce: yield* deps.random.uuidV4(),
    issuedAt: yield* Clock.currentTimeMillis,
  })

  return { payload, signature: yield* signer.key.sign(payload) }
})

const announce = Effect.fn('federation announce')(function* (signed: SignedHostRecord): Effect.fn.Return<void, RemoteError, Kernel> {
  const kernel = yield* Kernel
  yield* kernel.invoke(resourcesAnnounce, signed).pipe(Effect.mapError(toRemoteError))
})

const followRedirect = Effect.fn('follow redirect')(function* (json: Json): Effect.fn.Return<void, RemoteError, Kernel> {
  const redirect = decodeRedirect(json)
  if (Option.isNone(redirect)) return yield* protocolFailure('federation/redirect', 'a 409 answer without a Redirect body')
  yield* announce(redirect.value.host)
})

interface UnaryOptions<O> {
  readonly operation: FederatedOperationId
  readonly resource: string
  readonly encodedInput: Json
  readonly decodeOutput: (json: Json) => Effect.Effect<O, ThreadsStorageFailure>
  readonly participant: Participant
  readonly correlationId: string
}

/**
 * Sends one signed unary call to the current host, following owner-signed redirects. A stale record is corrected from
 * the host's 409 answer, so a caller never needs to know that the thread moved.
 */
const forwardUnary = Effect.fn('forward unary')(function* <O>(deps: FederationDeps, options: UnaryOptions<O>): Effect.fn.Return<O, RemoteError, Kernel> {
  const attempt = (hop: number): Effect.Effect<O, RemoteError, Kernel> =>
    Effect.gen(function* () {
      if (hop >= maxMoveHops) {
        return yield* new ThreadNotFound({
          thread: options.resource,
          hint: `this resource moved more than ${maxMoveHops} times in one call; re-resolve it and retry`,
        })
      }
      const known = yield* knownHost(deps, options.resource)
      if (known.record.installation === deps.identity.did) {
        return yield* new ThreadNotFound({
          thread: options.resource,
          hint: 'the newest owner-signed host record names this installation; re-resolve the resource and retry',
        })
      }
      const body = yield* signedRequest(deps, {
        operation: options.operation,
        encodedInput: options.encodedInput,
        resource: options.resource,
        host: known.record,
        participant: options.participant,
        correlationId: options.correlationId,
      }).pipe(Effect.mapError(toRemoteError))
      const response = yield* request(deps, { host: known.record, path: '/federation/call', body }).pipe(Effect.mapError(toRemoteError))
      const json = asAnswer(yield* response.json.pipe(Effect.mapError(error => toRemoteError(unreachable(known.record.url)(error)))))
      if (response.status === 200) return yield* options.decodeOutput(json)
      if (response.status === 409) {
        yield* followRedirect(json)
        return yield* attempt(hop + 1)
      }
      const wire = decodeWireError(json)
      if (Option.isNone(wire)) return yield* protocolFailure(options.operation, 'an HTTP error without a WireError body')
      return yield* failWire(wire.value, known.record.installation)
    })
  return yield* attempt(0)
})

/** Control signal for the watch consumer: the peer answered with the owner-signed address that replaces the one we used. */
class HostMoved extends Data.TaggedError('HostMoved')<{ readonly host: SignedHostRecord }> {}

export class RemoteThreads {
  static readonly send = (
    deps: FederationDeps,
    options: { readonly input: Schema.Schema.Type<typeof messagesSend.input>; readonly participant: Participant; readonly correlationId: string },
  ): Effect.Effect<Message, RemoteError, Kernel> =>
    forwardUnary(deps, {
      operation: 'messages.send',
      resource: options.input.thread,
      encodedInput: encodeSendInput(options.input),
      decodeOutput: json =>
        decodeMessage(json).pipe(
          Effect.mapError(error => protocolFailure('messages.send', error.message)),
          Effect.map(withResource(options.input.thread)),
          Effect.flatMap(message => Effect.map(localAuthors(deps, [message]), ([local]) => local ?? message)),
        ),
      participant: options.participant,
      correlationId: options.correlationId,
    })

  static readonly list = (
    deps: FederationDeps,
    options: { readonly input: Schema.Schema.Type<typeof messagesList.input>; readonly participant: Participant; readonly correlationId: string },
  ): Effect.Effect<Schema.Schema.Type<typeof messagesList.output>, ThreadNotFound | ThreadsStorageFailure | InvokeError, Kernel> =>
    forwardUnary(deps, {
      operation: 'messages.list',
      resource: options.input.thread,
      encodedInput: encodeListInput(options.input),
      decodeOutput: json =>
        decodePage(json).pipe(
          Effect.mapError(error => protocolFailure('messages.list', error.message)),
          Effect.flatMap(page =>
            Effect.map(localAuthors(deps, page.messages.map(withResource(options.input.thread))), messages => ({ messages, next: page.next })),
          ),
        ),
      participant: options.participant,
      correlationId: options.correlationId,
    }).pipe(Effect.mapError(toReadError))

  /**
   * A live remote watch that survives a move: the consumer reads NDJSON from the current host, and on a `Moved` line
   * announces the owner-signed redirect and reconnects with the last cursor, so the caller sees no gap and no duplicate.
   */
  static readonly watch = (
    deps: FederationDeps,
    options: { readonly input: Schema.Schema.Type<typeof messagesWatch.input>; readonly participant: Participant; readonly correlationId: string },
  ): Stream.Stream<MessagesEvent, ThreadNotFound | ThreadsStorageFailure | InvokeError, Kernel> =>
    Stream.scoped(
      Stream.unwrap(
        Effect.gen(function* () {
          // audit-justified unbounded-queue: fed by one remote stream reader that must not block on a slow consumer until the federation protocol has flow control
          const queue = yield* Queue.unbounded<MessagesEvent, RemoteError | Cause.Done>()
          const cursor = yield* Ref.make(options.input.cursor)
          const resource = options.input.thread
          const consume = (hop: number): Effect.Effect<void, RemoteError, Kernel> =>
            Effect.gen(function* () {
              const attempt = (nextHop: number): Effect.Effect<void, RemoteError | HostMoved, Kernel> =>
                Effect.gen(function* () {
                  if (nextHop >= maxMoveHops) {
                    return yield* new ThreadNotFound({
                      thread: resource,
                      hint: `this resource moved more than ${maxMoveHops} times in one watch; re-resolve it and resubscribe`,
                    })
                  }
                  const known = yield* knownHost(deps, resource)
                  if (known.record.installation === deps.identity.did) {
                    return yield* new ThreadNotFound({
                      thread: resource,
                      hint: 'the newest owner-signed host record names this installation; re-resolve the resource and resubscribe',
                    })
                  }
                  // Until an event names a cursor, the host opens the watch as the caller asked: on its tail, or on the newest page.
                  const reached = yield* Ref.get(cursor)
                  const encodedInput = encodeWatchInput(reached === undefined ? options.input : { thread: resource, cursor: reached })
                  const body = yield* signedRequest(deps, {
                    operation: 'messages.watch',
                    encodedInput,
                    resource,
                    host: known.record,
                    participant: options.participant,
                    correlationId: options.correlationId,
                  }).pipe(Effect.mapError(toRemoteError))
                  const response = yield* request(deps, { host: known.record, path: '/federation/watch', body }).pipe(Effect.mapError(toRemoteError))
                  if (response.status === 409) {
                    const json = asAnswer(yield* response.json.pipe(Effect.mapError(error => toRemoteError(unreachable(known.record.url)(error)))))
                    yield* followRedirect(json)
                    return yield* attempt(nextHop + 1)
                  }
                  if (response.status !== 200) {
                    const json = asAnswer(yield* response.json.pipe(Effect.mapError(error => toRemoteError(unreachable(known.record.url)(error)))))
                    const wire = decodeWireError(json)
                    if (Option.isNone(wire)) return yield* protocolFailure('messages.watch', 'an HTTP error without a WireError body')
                    return yield* failWire(wire.value, known.record.installation)
                  }
                  yield* response.stream.pipe(
                    Stream.mapError(error => toRemoteError(unreachable(known.record.url)(error))),
                    Stream.decodeText,
                    Stream.splitLines,
                    Stream.filter(line => line.length > 0),
                    Stream.mapEffect(line => decodeStreamLine(line).pipe(Effect.mapError(error => protocolFailure('messages.watch', error.message)))),
                    Stream.runForEach(line =>
                      Effect.gen(function* () {
                        if (line._tag === 'Element') {
                          const decoded = yield* decodeWatchEvent(line.output).pipe(
                            Effect.mapError(error => protocolFailure('messages.watch', error.message)),
                            Effect.map(resourceEvent(resource)),
                          )
                          const event: MessagesEvent =
                            decoded._tag === 'Snapshot'
                              ? { ...decoded, messages: yield* localAuthors(deps, decoded.messages) }
                              : { ...decoded, message: (yield* localAuthors(deps, [decoded.message]))[0] ?? decoded.message }
                          yield* Ref.set(cursor, event.cursor)
                          yield* Queue.offer(queue, event)
                          return
                        }
                        if (line._tag === 'Moved') {
                          yield* announce(line.host)
                          return yield* new HostMoved({ host: line.host })
                        }
                        return yield* failWire(line, known.record.installation)
                      }),
                    ),
                  )
                })
              yield* attempt(hop).pipe(
                Effect.catchTag('HostMoved', () => consume(hop + 1)),
                // A move that lands between the host's redirect check and the kernel call answers ThreadNotFound: retry to
                // pick up the owner-signed record instead of failing a live watch. Bounded by maxMoveHops.
                Effect.catchTag('ThreadNotFound', () => consume(hop + 1)),
              )
            })
          yield* consume(0).pipe(
            Effect.matchEffect({
              onFailure: error => Queue.fail(queue, error),
              onSuccess: () => Queue.end(queue),
            }),
            Effect.forkScoped,
          )

          return Stream.fromQueue(queue).pipe(Stream.mapError(toReadError))
        }),
      ),
    )
}
