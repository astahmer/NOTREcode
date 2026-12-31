import { InvalidInput, OperationDenied, OperationFailed, StreamStopped, WireError } from '@notrecode/kernel/errors'
import { onFollowing } from '@notrecode/kernel/following'
import { CallerGrant, CallerOwner, CallerSession, type CallerSessionShape, CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { type InvokeOptions, Kernel, type KernelShape, type PinRef } from '@notrecode/kernel/kernel-service'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { ByteSize, Cause, Context, Deferred, Duration, Effect, Exit, Fiber, FiberMap, Latch, Match, Option, Queue, Ref, Result, Schema, Stream } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { Socket } from 'effect/socket'
import { Authenticate, type Authenticated, type Presentation } from './authenticate.ts'
import { bodyText, withBodyLimit } from './body-limit.ts'
import { CallerClaims, type ClaimedCaller } from './caller-claim.ts'
import { type ConnectionHandle, type ConnectionRegistry, httpClientKey, type SessionTransport, type TrackedCall } from './connections.ts'
import { Unauthenticated } from './errors.ts'
import { encodeStopped, makeStreamHub, StreamConsumerLagged, streamKey, type StreamHubShape, type SharedElement } from './stream-hub.ts'
import { HealthProof } from './health.ts'
import { onThisMachine, type Upgrade } from './same-machine.ts'
import { ensureExposed, type Exposure, reachableBy } from './exposure.ts'
import { ContractFingerprint, ContractManifestSchema } from './contracts.ts'
import {
  plainFingerprintVersion,
  type ClientFrame,
  ClientInfo,
  type ConnectionLimits,
  type ContractFingerprints,
  Cursor,
  decodeClientFrame,
  defectCorrelationId,
  encodeHttpWireError,
  encodeServerFrame,
  Frames,
  flowControlVersion,
  followingVersion,
  InternalError,
  joinedFramesVersion,
  legacyProtocol,
  negotiate,
  type ProtocolRange,
  type ServerFrame,
  supportedProtocol,
} from './protocol.ts'
import { decodeJoinedCall, type JoinedCall } from './joined-call.ts'
import { SecureRandom } from 'effect/crypto'
import { sha256Hex } from './sha256.ts'
import { makeOutbox } from './outbox.ts'
import { conditionalFields, withField } from './conditional-reads.ts'

/** This machine's addresses and the name its system reports, as the entry point that can read them answers them. */
export interface TransportMachine {
  readonly addresses: ReadonlyArray<string>
  readonly hostname: string | undefined
}

export interface TransportOptions {
  /** Required: the operations this server serves. Everything else is denied. */
  readonly expose: Exposure
  /** How long a new WebSocket may stay silent before its `Hello`. Default 10 seconds. */
  readonly helloTimeout?: Duration.Input | undefined
  /**
   * How often an open stream re-runs its credential's `recheck`; a revoked or expired credential ends the stream with the
   * next call's refusal. Default 15 seconds.
   */
  readonly credentialRecheck?: Duration.Input | undefined
  /** Answer `GET /health` with `{ status: 'ok' }` (no auth, no data). Off by default; the runtime's server profile turns it on. */
  readonly health?: boolean | undefined
  /** The commit id this server was built from: `GET /health` answers it as `build`. Nothing else about the deployment. */
  readonly build?: string | undefined
  /**
   * A secret a caller on this machine knows too: `GET /health?nonce=<nonce>` then answers a `proof` that this server holds
   * it (`./health.ts`), so the caller can check who listens before it sends any credential.
   */
  readonly healthSecret?: string | undefined
  /**
   * This machine's addresses and name, read per call, so `local` says whether a page is the server's own (`onThisMachine`).
   * Left out by an entry that cannot know them (a browser, a test): then no call is taken for this machine.
   */
  readonly machine?: (() => Effect.Effect<TransportMachine>) | undefined
  /** Protocol versions this server speaks. Default: every version this package implements (`supportedProtocol`). */
  readonly protocol?: ProtocolRange | undefined
  /**
   * Elements a flow-controlled stream reads ahead of its consumer's credit. When they are all waiting and the stream
   * has a resume cursor, the server ends it with `Lagged` instead of holding more. Default 256.
   */
  readonly streamBuffer?: number | undefined
  /**
   * Largest client frame in UTF-8 bytes; a larger one is refused with a hint, the connection stays open. Default 32 MiB:
   * one frame carries the artifact store's largest attachment (20 MiB) as base64.
   */
  readonly maxFrameBytes?: number | undefined
  /** Invocations and streams one connection may run at once; one more is refused until one ends. Default 256. */
  readonly maxInFlight?: number | undefined
  /**
   * Opt-in client tracking (`makeConnectionRegistry`): who is connected, from where, and what each call is. Absent, the
   * server keeps its per-call path and pays nothing; present, one map entry per session and in-flight call.
   */
  readonly connections?: ConnectionRegistry | undefined
}

const defaultStreamBuffer = 256

/**
 * How long a stream's elements wait for others, so that they travel as one message: at most one message per window, and
 * the first after a quiet moment goes at once. Zero, the default, sends each on its own: the installation chooses
 * (`server.joinWindowMs`) and provides it once, so a device behind a relay is served as the page is.
 */
export const JoinWindow = Context.Reference<Duration.Duration>('notrecode/transport/JoinWindow', { defaultValue: () => Duration.zero })

const defaultLimits: ConnectionLimits = { maxFrameBytes: 32 * 1024 * 1024, maxInFlight: 256 }

const limitsOf = (options: { readonly maxFrameBytes?: number | undefined; readonly maxInFlight?: number | undefined }): ConnectionLimits => ({
  maxFrameBytes: options.maxFrameBytes ?? defaultLimits.maxFrameBytes,
  maxInFlight: options.maxInFlight ?? defaultLimits.maxInFlight,
})

const utf8 = new TextEncoder()

/** A conditional read's etag: the first 128 bits of the SHA-256 of the output's JSON text. */
const etagOf = (text: string) => Effect.map(sha256Hex(text, globalThis.crypto?.subtle), hex => hex.slice(0, 32))

/** UTF-8 size of a frame; a string is never more than three bytes per UTF-16 unit, so most frames skip encoding. */
const frameBytes = (raw: string, limit: number) => (raw.length * 3 <= limit ? raw.length : utf8.encode(raw).byteLength)

// The encoder writes `_tag`, `id` and `operation` first, so an oversized request names itself without decoding its input.
const requestHead = /^\{"_tag":"(?:Invoke|Stream)","id":"((?:[^"\\]|\\.)*)","operation":"((?:[^"\\]|\\.)*)"/u

const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))

/** A JSON string literal's body (as `requestHead` captured it), unescaped. */
const unescaped = (body: string) => Option.getOrElse(decodeJsonString(`"${body}"`), () => body)

const frameTooLarge = (options: { readonly operation: string; readonly bytes: number | undefined; readonly limit: number }) =>
  new InvalidInput({
    operationId: options.operation,
    by: 'transport',
    message: `the request frame is ${options.bytes === undefined ? 'larger' : `${options.bytes} bytes`}, over this server's ${options.limit}-byte limit`,
    hint: 'Send a smaller input (pass large content as an artifact or a file reference), or raise server.maxFrameBytes on the server.',
  })

/** Who a joined call that did not decode was from, when it says so. */
const readManifest = Schema.decodeUnknownOption(ContractManifestSchema)
const decodeCallHead = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String, operation: Schema.String }))

/**
 * Not the transport's exposure: `by: 'transport'` is the refusal a client reads as "this install does not serve that
 * operation" (`exposure.ts`), so a busy connection carries its own `by` and keeps its reason and hint.
 */
const tooManyInFlight = (operation: string, limit: number) =>
  new OperationDenied({
    operationId: operation,
    by: 'transport/limits',
    reason: 'The server is busy and did not take this',
    hint: `Retry in a moment. One connection runs at most ${limit} requests at once; server.maxInFlight on the server raises it.`,
  })

/** Close code sent after `Rejected`, in the application range (4000–4999). */
const rejectedCloseCode = 4401

/** Close code sent after `Incompatible`: no protocol version in common. */
const incompatibleCloseCode = 4426

/** Close code sent when the server's owner ends the connection (`ConnectionRegistry.disconnect`). */
const disconnectedCloseCode = 4408

/**
 * Close code for a socket that sent no Hello before `helloTimeout`. No `Rejected` goes first: a late Hello says nothing
 * about the token (a frozen browser tab completes its handshake but runs no script), so the client sees a drop and dials
 * again instead of ending as refused.
 */
const helloTimeoutCloseCode = 4400

interface Dispatch {
  readonly kernel: KernelShape
  readonly exposure: Exposure
  /** The credential: what may be called (exposure, ceiling, grant, recheck), whoever the calls run as. */
  readonly authenticated: Authenticated
  /**
   * The agent the calls run as, when a command from an agent's shell presented the owner's token (`./caller-claim.ts`):
   * they carry neither the owner flag nor a live session, which would both answer for the person.
   */
  readonly claimed?: ClaimedCaller | undefined
  readonly session?: CallerSessionShape
  /** What the connection said it is, when it said anything: the `channel` every call it dispatches carries. */
  readonly client?: ClientInfo | undefined
  /**
   * Asked once more after `exposed` and right before the operation runs: an owner who ended the session while the call
   * waited to start refuses it there, which the admission window (up to hundreds of ms on a load) would otherwise miss.
   */
  readonly beforeRun?: Effect.Effect<void, WireError> | undefined
}

interface Request {
  readonly operation: string
  readonly input: unknown
  readonly correlationId: string
  /** The behavior the caller pins this call to (`InvokeOptions.pin`), absent for the current one. */
  readonly pin: PinRef | undefined
}

/** Who a dispatched call runs as: the claimed agent, else the credential's own participant. */
const runsAs = (dispatch: Dispatch) => {
  if (dispatch.claimed !== undefined) return { ...dispatch.claimed, owner: false }
  const { participant, scope, owner } = dispatch.authenticated
  return { participant, scope, owner: owner === true }
}

const invocationOf = (dispatch: Dispatch, request: Request): Invocation => {
  const { participant, scope } = runsAs(dispatch)
  const base = {
    participant,
    scope,
    correlationId: request.correlationId,
  }
  // The client kind is the surface (`cli`, `web`, `tui`): a record the call writes says where it came from.
  return dispatch.client === undefined ? base : { ...base, channel: dispatch.client.kind }
}

/**
 * The caller's credential as of this call (`Authenticated.recheck`), then the exposure, which also enforces the
 * credential's own ceiling. Both run before anything else, on every invoke and every stream, over both channels.
 */
const exposed = (dispatch: Dispatch, operationId: string) =>
  Effect.andThen(
    stillAuthenticated(dispatch, operationId),
    ensureExposed({
      kernel: dispatch.kernel,
      exposure: dispatch.exposure,
      operationId,
      participant: dispatch.authenticated.participant,
      ceiling: dispatch.authenticated.ceiling,
      owner: dispatch.authenticated.owner,
    }),
  ).pipe(Effect.andThen(dispatch.claimed === undefined ? Effect.void : refuseOwnerOnly(dispatch, operationId)))

/** An owner-only operation is the person's own decision: the owner's token opens it, an agent holding that token does not. */
const refuseOwnerOnly = (dispatch: Dispatch, operationId: string) =>
  Effect.flatMap(dispatch.kernel.operation(operationId), operation =>
    reachableBy(operation, runsAs(dispatch).owner) ? Effect.void : Effect.fail(CallerClaims.ownerOnly(operationId)),
  )

const stillAuthenticated = (dispatch: Dispatch, operationId: string): Effect.Effect<void, OperationDenied> =>
  dispatch.authenticated.recheck === undefined
    ? Effect.void
    : dispatch.authenticated.recheck.pipe(
        Effect.catchTag('Unauthenticated', error =>
          Effect.fail(
            new OperationDenied({
              operationId,
              // Not the transport's exposure: the credential itself stopped holding, and a client can tell the two apart
              // ('transport' means "not exposed to this token"). The reason and the hint stay the resolver's own.
              by: 'credential',
              reason: error.reason,
              hint: 'The credential this connection opened with no longer holds: ask the installation’s owner for a new one, then reconnect.',
            }),
          ),
        ),
      )

/**
 * A stream held only while its credential holds: the recheck runs again every `every`, and its refusal ends the stream,
 * also while a pull waits. Each pull races the recheck instead of `Stream.interruptWhen`, whose merge pulls the source
 * one element ahead of its consumer and so past the credit flow control grants (`deploy/test/relay-flow.system.test.ts`).
 */
const whileCredentialHolds = <A, E, R>(
  dispatch: Dispatch,
  operationId: string,
  every: Duration.Input,
  stream: Stream.Stream<A, E, R>,
): Stream.Stream<A, E | OperationDenied, R> =>
  dispatch.authenticated.recheck === undefined
    ? stream
    : Stream.transformPull(stream, (pull, scope) =>
        Effect.map(Effect.forkIn(Effect.forever(Effect.andThen(Effect.sleep(every), stillAuthenticated(dispatch, operationId))), scope), refused =>
          Effect.raceFirst(pull, Fiber.join(refused)),
        ),
      )

/**
 * What the caller may use, as the kernel's `CallerGrant`: its grant, narrowed by its own ceiling when it has one, so a
 * guest's ceiling also caps what it may start. Absent only when the credential has neither (an unrestricted caller).
 */
const callerGrantOf = (authenticated: Authenticated): ReadonlySet<string> | undefined => {
  const { granted, ceiling } = authenticated
  if (ceiling === undefined) return granted
  if (granted === undefined) return ceiling
  return new Set([...granted].filter(operationId => ceiling.has(operationId)))
}

/** The caller's grant, for the operations that must check what they start against it; a caller without one is unrestricted. */
const grantEffect = <A, E, R>(dispatch: Dispatch, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
  const grant = callerGrantOf(dispatch.authenticated)
  return grant === undefined ? effect : Effect.provideService(effect, CallerGrant, grant)
}

/** The same grant on a stream's environment: provided for the whole stream, so every element reads it. */
const grantStream = <A, E, R>(dispatch: Dispatch, stream: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> => {
  const grant = callerGrantOf(dispatch.authenticated)
  return grant === undefined ? stream : Stream.provideService(stream, CallerGrant, grant)
}

/** The owner flag, for the reads that only the installation owner at their own machine may have. */
const ownerEffect = <A, E, R>(dispatch: Dispatch, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  runsAs(dispatch).owner ? Effect.provideService(effect, CallerOwner, true) : effect

const ownerStream = <A, E, R>(dispatch: Dispatch, stream: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
  runsAs(dispatch).owner ? Stream.provideService(stream, CallerOwner, true) : stream

const invalidResume = (operationId: string, step: 'decode' | 'encode', message: string) =>
  new InvalidInput({
    operationId,
    by: 'transport',
    message: `could not ${step} the input resumed at this cursor: ${message}`,
    hint: 'Restart the stream without a cursor; the cursor belongs to an older input shape.',
  })

/**
 * The encoded input a stream starts from. With a cursor and a kernel `resume` contract, the input is decoded with the
 * operation's JSON codec (the kernel's boundary), continued by `resume.from`, then encoded again for `streamEncoded`.
 * A cursor on an operation without a contract keeps the older shape: an object input with its `cursor` field set.
 */
const resolveStartInput = (operation: AnyOperation, input: unknown, cursor: string | undefined): Effect.Effect<unknown, InvalidInput> => {
  if (cursor === undefined) return Effect.succeed(input)
  const resume = operation.resume
  if (resume === undefined)
    return Option.match(Cursor.withInput(input, cursor), {
      onNone: () => Effect.fail(cursorRejected(operation.id)),
      onSome: resumed => Effect.succeed(resumed),
    })
  const codec = Schema.toCodecJson(operation.input)
  return Schema.decodeUnknownEffect(codec)(input).pipe(
    Effect.mapError(error => invalidResume(operation.id, 'decode', error.message)),
    Effect.map(decoded => resume.from(decoded, cursor)),
    Effect.flatMap(resumed => Schema.encodeUnknownEffect(codec)(resumed).pipe(Effect.mapError(error => invalidResume(operation.id, 'encode', error.message)))),
  )
}

/** One connection's `Authenticate`: every check it makes presents the token where the connection was opened. */
const presentedAt = (authenticate: Authenticate['Service'], presentation: Presentation): Authenticate['Service'] => ({
  authenticate: token => authenticate.authenticate(token, presentation),
})

/** The refusal of a call whose session the owner ended, or whose connection is gone and whose own call ended with it. */
const sessionEnded = (operationId: string) =>
  new OperationDenied({
    operationId,
    // Not the exposure either: a session that stopped being current is its own refusal, with its own step.
    by: 'transport/session',
    reason: 'this authenticated session is no longer current',
    hint: 'Reconnect to the installation and pair the tab again.',
  })

/**
 * Whether this call is a write. A mutation the server received whole outlives the socket that sent it (`serveConnection`
 * waits for it when the connection ends); a read or a stream still ends with its connection, as it always did.
 */
const mutationOf = (kernel: KernelShape, operation: string): Effect.Effect<boolean> =>
  kernel.operation(operation).pipe(
    Effect.map((found: AnyOperation) => found.kind === 'mutation'),
    Effect.orElseSucceed(() => false),
  )

/** Writes still running after their caller left, and how many this server takes at once (`serveConnection` adopts them). */
interface Finishing {
  readonly outliving: Ref.Ref<number>
  readonly limit: number
}

const liveSession = (options: {
  readonly dispatch: Dispatch
  readonly authenticate: Authenticate['Service']
  /**
   * The server's own `Authenticate`, which names the transport: a connection's checks present the token at its `Host`
   * (`presentedAt`), but a tab paired over the socket and a caller over `POST /invoke` of one server share this source.
   */
  readonly source?: Authenticate['Service']
  readonly token: string
  /** `ended` is the owner ending the session (`ConnectionRegistry.disconnect`), not the caller leaving. */
  readonly connection?: { active: boolean; ended?: boolean }
  /**
   * Whether the call this session belongs to still runs (`serveConnection`'s `writing`): a write keeps the session it was
   * given while it runs. Absent, the session is the connection's, which is current only while the connection is.
   */
  readonly running?: (() => boolean) | undefined
  /** Whether the call came from a page on this machine (`onThisMachine`), when the entry point can tell. */
  readonly local?: boolean | undefined
}): CallerSessionShape => ({
  source: options.source ?? options.authenticate,
  connection: options.connection,
  local: options.local,
  check: operation =>
    Effect.gen(function* () {
      const denied = () => sessionEnded(operation)
      // The connection's session is strict, as it always was: once the connection is gone it answers for nothing, a
      // session a plugin kept from a closed tab included. A write that outlived a caller that simply left keeps its own
      // session, and only while that call runs. Asked after the credential too, so a page that leaves while its token is
      // being checked is not lent out for the rest of that check.
      const lapsed = () => Effect.sync(() => options.connection?.ended === true || (options.connection?.active === false && options.running?.() !== true))
      if (yield* lapsed()) return yield* denied()
      const authenticated = yield* options.authenticate.authenticate(options.token).pipe(Effect.mapError(denied))
      const dispatch = { ...options.dispatch, authenticated }
      yield* exposed(dispatch, operation)
      const grant = callerGrantOf(authenticated)
      if (grant !== undefined && !grant.has(operation)) return yield* denied()
      if (yield* lapsed()) return yield* denied()

      const checked = { participant: authenticated.participant, scope: authenticated.scope, owner: authenticated.owner === true, grant }
      return authenticated.login === undefined ? checked : { ...checked, login: authenticated.login }
    }),
})

/**
 * The kernel options a request carries. A pin travels as the caller sent it: the kernel decides whether it still serves
 * that behavior, and refuses with `PlanDrift` when it does not, exactly as it does for a local caller.
 */
const pinOf = (request: Request): InvokeOptions | undefined => (request.pin === undefined ? undefined : { pin: request.pin })

const invoke = (dispatch: Dispatch, request: Request) =>
  ownerEffect(
    dispatch,
    grantEffect(
      dispatch,
      exposed(dispatch, request.operation).pipe(
        Effect.andThen(dispatch.beforeRun ?? Effect.void),
        Effect.andThen(dispatch.kernel.invokeEncoded(request.operation, request.input, pinOf(request))),
        Effect.provideService(CurrentInvocation, invocationOf(dispatch, request)),
        Effect.provideService(CallerSession, dispatch.session),
        Effect.withSpan('operation invoke', { attributes: { operation: request.operation, participant: runsAs(dispatch).participant.id } }),
      ),
    ),
  )

/** The authorization half of a subscription: the credential, the exposure, then the operation and its resumed input. */
const prepare = (dispatch: Dispatch, request: Request, cursor: string | undefined) =>
  exposed(dispatch, request.operation).pipe(
    Effect.andThen(dispatch.kernel.operation(request.operation)),
    Effect.flatMap((operation: AnyOperation) => Effect.map(resolveStartInput(operation, request.input, cursor), input => ({ operation, input }))),
  )

/**
 * Elements one subscriber receives, and the authority they are produced under. Provided on the whole stream, because the
 * kernel reads the invocation and the session when the stream starts, not when it is built.
 *
 * The session travels on a `private` source only: a read the transport runs for one subscriber alone belongs to that
 * socket's credential, so an operation that rechecks its own caller sees the authenticated participant and its ceiling
 * on the initial read, on every element after it, and on a reconnected stream's fresh credential. A `shared` source is
 * read once for every subscriber of the fanout key, so it must carry no subscriber's session: it sees the caller's
 * grant and owner flag (both part of the key) and nothing that would name one subscriber as the caller. Per-subscriber
 * delivery is guarded separately, by `whileCredentialHolds` on the subscription each subscriber opened.
 *
 * Each element leaves with the cursor its operation declares (`resume.cursor`), else the one in its own field.
 */
const elementsOf = (
  mode: 'private' | 'shared',
  dispatch: Dispatch,
  request: Request,
  prepared: { readonly operation: AnyOperation; readonly input: unknown },
): Stream.Stream<SharedElement, WireError> =>
  dispatch.kernel.streamEncodedElements(request.operation, prepared.input, pinOf(request)).pipe(
    // Each element arrives with the cursor the kernel took from its typed value (`resume.cursor`), so the transport
    // never decodes an element it just encoded. An operation with no resume contract keeps the older shape: the cursor
    // in the element's own field. The JSON is made here, once, so every subscriber's frame reuses those bytes.
    Stream.map(element => {
      const output = element.output
      const cursor = element.cursor ?? Cursor.ofField(output)
      return { output, cursor, encoded: JSON.stringify(output) ?? 'null' }
    }),
    Stream.provideService(CurrentInvocation, invocationOf(dispatch, request)),
    stream => (mode === 'private' ? Stream.provideService(stream, CallerSession, dispatch.session) : stream),
    stream => ownerStream(dispatch, grantStream(dispatch, stream)),
  )

const stream = (dispatch: Dispatch, request: Request, cursor: string | undefined) =>
  Stream.unwrap(Effect.map(prepare(dispatch, request, cursor), prepared => elementsOf('private', dispatch, request, prepared)))

/**
 * The elements one subscriber receives. Authorization runs per subscriber whatever happens next. A read whose contract
 * says fanout is then shared: the transport passes the hub a key covering everything an element may depend on — the
 * operation, the resumed input, the caller, its scope, its owner flag and its grant — so subscribers share one run and
 * one encoding only when they would have received the same elements anyway. Every other read keeps its own source,
 * which is what a stream whose first element is a snapshot of what the subscriber must show needs. A pinned subscriber
 * keeps its own source: the hub's key names no pin, so sharing one would hand it elements of another generation. So does
 * one that resumes from a cursor: two pages back from the same drop ask for the same place, and the second would join a
 * run that already sent what both came back for.
 */
const sourceOf = (options: {
  readonly dispatch: Dispatch
  readonly request: Request
  readonly cursor: string | undefined
  readonly hub: StreamHubShape
  /** How often the credential is rechecked while this subscriber is open; its refusal ends the subscriber alone. */
  readonly credentialRecheck: Duration.Input
  /** Run once the operation says it follows; a run shared through the hub says nothing. */
  readonly onFollowing: Effect.Effect<void>
}) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const prepared = yield* prepare(options.dispatch, options.request, options.cursor)

      const held = <A, E, R>(source: Stream.Stream<A, E, R>) =>
        whileCredentialHolds(options.dispatch, options.request.operation, options.credentialRecheck, source)
      if (prepared.operation.fanout !== true || options.request.pin !== undefined || options.cursor !== undefined)
        return held(elementsOf('private', options.dispatch, options.request, prepared).pipe(onFollowing(options.request.operation, options.onFollowing)))
      const { participant, scope, owner } = runsAs(options.dispatch)
      const key = streamKey({
        operation: options.request.operation,
        input: prepared.input,
        participant,
        scope,
        owner,
        grant: callerGrantOf(options.dispatch.authenticated),
      })
      // Wrapped per subscriber, after `subscribe`: a revoked subscriber is cut alone and the shared run keeps serving the rest.
      return held(
        options.hub.subscribe({
          key,
          operationId: options.request.operation,
          source: elementsOf('shared', options.dispatch, options.request, prepared),
        }),
      )
    }),
  )

const isSocketClosed = (error: Socket.SocketError) => error.reason._tag === 'SocketCloseError'

const protocolError = (error: Schema.SchemaError): ServerFrame => ({ _tag: 'ProtocolError', message: error.message })

const cursorRejected = (operationId: string) =>
  new InvalidInput({
    operationId,
    by: 'transport',
    message: `${operationId} takes no resume cursor: it must declare a kernel resume contract, or accept an object input with an optional cursor field`,
    hint: `Subscribe to ${operationId} without a cursor.`,
  })

const helloTimedOut = 'no Hello frame in time; send Hello { token } as the first frame'

const readHello = (
  frame: ClientFrame | undefined,
): Effect.Effect<{ readonly token: string; readonly protocol: ProtocolRange; readonly client: ClientInfo | undefined }, Unauthenticated> =>
  frame?._tag === 'Hello'
    ? Effect.succeed({ token: frame.token, protocol: frame.protocol ?? legacyProtocol, client: frame.client })
    : Effect.fail(new Unauthenticated({ reason: 'the first frame must be Hello { token }; nothing runs before it' }))

const ClientHeader = Schema.decodeUnknownOption(Schema.fromJsonString(ClientInfo))

/** The `x-notrecode-client` header is untrusted and optional: an undecodable or oversized one leaves the client unknown. */
const clientOf = (header: string | undefined): ClientInfo | undefined => {
  if (header === undefined || frameBytes(header, 1024) > 1024) return undefined
  const decoded = ClientHeader(header)
  return Option.isSome(decoded) ? decoded.value : undefined
}

/**
 * Registry bookkeeping around one call. Without a registry the call effect runs untouched: an installation that does not
 * opt in pays nothing per call (rule 6), one that does pays one map set and delete.
 */
const tracked = <A, E>(handle: ConnectionHandle | undefined, call: TrackedCall, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  handle === undefined
    ? effect
    : Effect.sync(() => handle.started(call)).pipe(Effect.andThen(effect), Effect.ensuring(Effect.sync(() => handle.ended(call.requestId))))

const incompatibleHint = (server: ProtocolRange, client: ProtocolRange) =>
  client.max < server.min
    ? `This server speaks transport protocol ${server.min}–${server.max} and the client at most ${client.max}: upgrade the client (notre upgrade, or @notrecode/sdk to the server's version).`
    : `This server speaks transport protocol ${server.min}–${server.max} and the client at least ${client.min}: upgrade the server (notre upgrade on that installation), or connect with an older client.`

const sameContracts = (held: ContractFingerprints | undefined, current: ContractFingerprints | undefined): boolean => {
  if (held === undefined || current === undefined) return held === current
  const ids = Object.keys(current)
  return ids.length === Object.keys(held).length && ids.every(id => held[id] === current[id])
}

/** The contract fingerprints of every operation this participant may call: what the client compares its own against. */
const exposedContracts = Effect.fn('exposed contracts')(function* (dispatch: Dispatch, version: number): Effect.fn.Return<ContractFingerprints> {
  const exposure = dispatch.exposure
  const participant = dispatch.authenticated.participant
  const ceiling = dispatch.authenticated.ceiling
  const operations = (yield* dispatch.kernel.operations).filter(
    operation =>
      (ceiling === undefined || ceiling.has(operation.id)) &&
      reachableBy(operation, runsAs(dispatch).owner) &&
      (typeof exposure === 'function' ? exposure(operation, participant) : exposure.includes(operation.id)),
  )
  const entries = yield* Effect.forEach(operations, operation =>
    Effect.map(ContractFingerprint.of(operation, version), fingerprint => [operation.id, fingerprint] as const),
  )

  return Object.fromEntries(entries)
})

/** Elements the client still accepts on one stream: the sender takes one per element and waits at zero. */
interface CreditGate {
  readonly grant: (n: number) => void
  readonly take: Effect.Effect<void>
  readonly available: () => number
}

const makeCreditGate = (initial: number): CreditGate => {
  let available = initial
  const positive = Latch.makeUnsafe(initial > 0)
  const take: Effect.Effect<void> = Effect.suspend(() => {
    if (available === 0) return Effect.andThen(positive.await, take)
    available -= 1
    if (available === 0) positive.closeUnsafe()
    return Effect.void
  })
  return {
    grant: n => {
      available += n
      if (available > 0) positive.openUnsafe()
    },
    take,
    available: () => available,
  }
}

interface Outgoing {
  readonly output: unknown
  readonly cursor: string | undefined
  /** The output as JSON, made once per element so every subscriber's frame reuses it. */
  readonly encoded: string
}

/**
 * Version-2 stream delivery. A pump reads the operation into a bounded buffer; the sender sends one buffered element
 * per credit. A full buffer while the client still has credit only means the socket is slower than the source: the pump
 * waits. A full buffer with no credit left means the consumer is behind: if the last element sent carries a cursor, the
 * stream ends with `Lagged { cursor }` (the client resubscribes from it once it caught up, so a lag costs a re-read,
 * never memory); without a cursor the pump keeps waiting, so the operation's own source is backpressured.
 */
const flowControlled = <E>(options: {
  readonly source: Stream.Stream<Outgoing, E>
  readonly gate: CreditGate
  readonly buffer: number
  readonly element: (outgoing: Outgoing) => Effect.Effect<void>
}): Effect.Effect<{ readonly _tag: 'Completed' } | { readonly _tag: 'Lagged'; readonly cursor: string }, E> =>
  Effect.gen(function* () {
    const buffered = yield* Queue.bounded<Outgoing, E | Cause.Done>(options.buffer)
    const lagged = yield* Deferred.make<string>()
    let lastSent: string | undefined
    /** The cursor to resume from when the consumer is behind and the stream can resume; `undefined` keeps waiting. */
    const behind = () => (options.gate.available() === 0 && Queue.isFullUnsafe(buffered) ? lastSent : undefined)
    const lag = (cursor: string) => Effect.andThen(Deferred.succeed(lagged, cursor), Effect.never)
    const enqueue = (outgoing: Outgoing): Effect.Effect<void> => {
      if (Queue.offerUnsafe(buffered, outgoing)) return Effect.void
      const resumeAt = behind()
      return resumeAt === undefined ? Queue.offer(buffered, outgoing) : lag(resumeAt)
    }
    yield* options.source.pipe(
      Stream.runForEach(enqueue),
      Effect.matchCause({
        onSuccess: () => Queue.endUnsafe(buffered),
        onFailure: cause => Queue.failCauseUnsafe(buffered, cause),
      }),
      Effect.forkScoped,
    )
    // Credit first: an element stays buffered (and the buffer full) until the consumer can take it.
    const sender = Effect.suspend(() => {
      const resumeAt = behind()
      return resumeAt === undefined ? options.gate.take : lag(resumeAt)
    }).pipe(
      Effect.andThen(Queue.take(buffered)),
      Effect.flatMap(outgoing =>
        Effect.map(options.element(outgoing), () => {
          if (outgoing.cursor !== undefined) lastSent = outgoing.cursor
        }),
      ),
      Effect.forever,
      Effect.catchTag('Done', () => Effect.succeed({ _tag: 'Completed' as const })),
    )
    return yield* Effect.raceFirst(
      sender,
      Effect.map(Deferred.await(lagged), cursor => ({ _tag: 'Lagged' as const, cursor })),
    )
  }).pipe(Effect.scoped)

/** A socket's credential with the agent its address names; a claim that does not hold ends the connection as a refused token does. */
const claimedOn =
  (url: string | undefined) =>
  (authenticated: Authenticated): Effect.Effect<{ readonly authenticated: Authenticated; readonly claimed: ClaimedCaller | undefined }, Unauthenticated> =>
    url === undefined
      ? Effect.succeed({ authenticated, claimed: undefined })
      : Effect.fromResult(CallerClaims.of({ url, authenticated })).pipe(
          Effect.mapError(reason => new Unauthenticated({ reason })),
          Effect.map(claimed => ({ authenticated, claimed: Option.getOrUndefined(claimed) })),
        )

const serveConnection = (options: {
  readonly socket: Socket.Socket
  readonly connectionId: string
  readonly kernel: KernelShape
  readonly authenticate: Authenticate['Service']
  readonly exposure: Exposure
  readonly helloTimeout: Duration.Input
  readonly credentialRecheck: Duration.Input
  readonly protocol: ProtocolRange
  readonly streamBuffer: number
  readonly limits: ConnectionLimits
  readonly joinWindow: Duration.Duration
  /** One per listening server: the encoded streams every connection of it shares, fanned out to their subscribers. */
  readonly hub: StreamHubShape
  /** One per listening server: the writes still running after their caller left (`Finishing`). */
  readonly finishing: Finishing
  readonly connections?: ConnectionRegistry | undefined
  readonly remoteAddress?: string | undefined
  /** Whether the upgrade came from this machine (`fromHere`): what a page on the server's own screen says. */
  readonly local?: boolean | undefined
  readonly transport?: SessionTransport | undefined
  /** The upgrade request's `Host`: every check on this connection presents the token there. */
  readonly host?: string | undefined
  /** The upgrade request's address, which may name the agent that calls; a relay channel or a pipe has none. */
  readonly url?: string | undefined
}) =>
  Effect.gen(function* () {
    const authenticate = presentedAt(options.authenticate, { host: options.host })
    const pull = yield* Socket.readerString(options.socket)
    const writer = yield* options.socket.writer
    // A frame for a peer that already left has nowhere to go; the closed socket ends this connection right after.
    const sendText = (text: string) =>
      writer.write(text).pipe(Effect.catchTag('SocketError', error => Effect.logDebug('frame dropped on a closed connection', error.reason._tag)))
    // The handshake: one frame per message, whatever the peer speaks.
    const greet = (frame: ServerFrame) => sendText(encodeServerFrame(frame))

    const firstFrames = yield* pull.pipe(Effect.timeoutOption(options.helloTimeout))
    if (Option.isNone(firstFrames)) {
      yield* writer.write(new Socket.CloseEvent(helloTimeoutCloseCode, helloTimedOut))
      return
    }
    const [first, ...rest] = firstFrames.value
    const opening = yield* decodeClientFrame(first).pipe(
      Effect.mapError(error => new Unauthenticated({ reason: `undecodable first frame: ${error.message}` })),
      Effect.flatMap(readHello),
      Effect.flatMap(hello =>
        Effect.map(Effect.flatMap(authenticate.authenticate(hello.token), claimedOn(options.url)), ({ authenticated, claimed }) => ({
          authenticated,
          claimed,
          token: hello.token,
          rest,
          client: hello.protocol,
          info: hello.client,
          contractsEtag: Option.getOrUndefined(conditionalFields(first))?.contractsEtag,
          version: negotiate(options.protocol, hello.protocol),
        })),
      ),
      Effect.catchTag('Unauthenticated', error =>
        greet({ _tag: 'Rejected', reason: error.reason }).pipe(
          Effect.andThen(writer.write(new Socket.CloseEvent(rejectedCloseCode, 'unauthenticated'))),
          Effect.as(undefined),
        ),
      ),
    )
    if (!opening) return
    const version = opening.version
    if (version === undefined) {
      yield* greet({ _tag: 'Incompatible', supported: options.protocol, hint: incompatibleHint(options.protocol, opening.client) })
      yield* writer.write(new Socket.CloseEvent(incompatibleCloseCode, 'no common protocol version'))
      return
    }
    const authenticated = opening.authenticated
    // Set by `serveConnection`'s own finalizer, before anything it starts or waits for: the connection is over as soon as
    // its scope closes, whatever a write it still owes keeps running under it.
    const connection = { active: true, ended: false }
    const starting: Dispatch = { kernel: options.kernel, exposure: options.exposure, authenticated, claimed: opening.claimed, client: opening.info }
    const dispatch: Dispatch =
      opening.claimed === undefined
        ? {
            ...starting,
            session: liveSession({ dispatch: starting, authenticate, source: options.authenticate, token: opening.token, connection, local: options.local }),
          }
        : starting
    const flow = version >= flowControlVersion
    yield* Effect.annotateCurrentSpan('participant', authenticated.participant.id)
    yield* Effect.annotateCurrentSpan('protocol', version)

    const contracts = flow ? exposedContracts(dispatch, version) : Effect.succeed(undefined)
    const welcome = yield* options.kernel.generation
    const welcomeContracts = yield* contracts
    // Only a client that named its contracts' etag hears theirs: every other peer reads the Welcome it always did.
    const contractsEtag = opening.contractsEtag !== undefined && welcomeContracts !== undefined ? yield* etagOf(JSON.stringify(welcomeContracts)) : undefined
    const welcomeFrame = encodeServerFrame({
      _tag: 'Welcome',
      participant: runsAs(dispatch).participant,
      generation: welcome,
      protocol: version,
      contracts: contractsEtag !== undefined && contractsEtag === opening.contractsEtag ? undefined : welcomeContracts,
      limits: flow ? options.limits : undefined,
    })
    yield* sendText(contractsEtag === undefined ? welcomeFrame : withField({ frame: welcomeFrame, name: 'contractsEtag', value: contractsEtag }))
    const outbox = yield* makeOutbox({
      write: sendText,
      window: version >= joinedFramesVersion ? options.joinWindow : Duration.zero,
    })
    const send = (frame: ServerFrame) => outbox.send(encodeServerFrame(frame))
    const runFork = Effect.runForkWith(yield* Effect.context<never>())
    // Ended by the owner: the close frame tells the peer why, and the read loop stops here, whatever the socket does next.
    const disconnected = yield* Deferred.make<void>()
    const tracking = options.connections?.open({
      id: options.connectionId,
      transport: options.transport ?? 'websocket',
      participant: authenticated.participant,
      client: opening.info,
      remoteAddress: options.remoteAddress,
      login: authenticated.login,
      disconnect: () => {
        // The owner ends the session, which is not a caller leaving: a write that has not started is refused from here on.
        connection.ended = true
        void runFork(
          writer
            .write(new Socket.CloseEvent(disconnectedCloseCode, 'disconnected by the server owner'))
            .pipe(Effect.ignore, Effect.andThen(Deferred.succeed(disconnected, undefined))),
        )
      },
    })
    if (tracking !== undefined) yield* Effect.addFinalizer(() => Effect.sync(() => tracking.close()))
    // A new generation seldom changes a contract, and the client keeps the fingerprints it holds when a frame names none.
    let told = welcomeContracts
    yield* options.kernel.generations.pipe(
      Stream.filter(generation => generation.id > welcome.id),
      Stream.runForEach(generation =>
        Effect.flatMap(contracts, current => {
          const unchanged = sameContracts(told, current)
          told = current
          return send({ _tag: 'Generation', generation, contracts: unchanged ? undefined : current })
        }),
      ),
      Effect.forkScoped,
    )

    // Closing the socket ends the read loop: the scope interrupts every call it still runs, except the writes the
    // finalizer below waits for first. `writing` names them: a mutation the caller pressed was received whole, so it is
    // the server's to finish.
    const running = yield* FiberMap.make<string>()
    const writing = new Set<string>()
    /**
     * A caller that leaves does not take its write with it. This runs before the scope interrupts what is left: joined
     * calls still queued start here (the loop that would have started them left with the socket), and the writes still
     * running are waited for. An interrupt, which is the server ending, stops the wait, and the scope then interrupts
     * them as it always did. `finishing.limit` bounds what a client that connects and leaves again can pile up: past it,
     * a write ends with its socket as before. Reads and streams are waited for by nobody.
     */
    yield* Effect.addFinalizer(() =>
      // First, before a write is started or waited for: the connection is over, so every session it lent — its own and the
      // ones a plugin kept — answers for nothing from here on. A call still running under it keeps its own.
      Effect.andThen(
        Effect.sync(() => {
          connection.active = false
        }),
        Effect.interruptible(
          Effect.gen(function* () {
            // The registry says so at once too: what lingers below is a call the connection received, not a session a
            // person can still reach.
            if (tracking !== undefined) tracking.close()
            yield* Fiber.interrupt(draining)
            // Whatever the read loop left queued, taken without waiting: an empty queue is the common case.
            const queued = yield* Queue.clear(joined)
            // One message starts in one step, as the loop would have started it: the write's kind is looked up here, and a
            // lookup cut in half would end that write with the connection.
            yield* Effect.forEach(
              queued,
              message =>
                Effect.uninterruptible(
                  Effect.forEach(message.calls, call => (unstarted.delete(call.id) && call._tag === 'Invoke' ? admit(call, call.ifNoneMatch) : Effect.void), {
                    discard: true,
                  }),
                ),
              { discard: true },
            )
            const still = (yield* Effect.forEach([...writing], id => FiberMap.get(running, id), { discard: false })).flatMap(found =>
              Option.isSome(found) ? [found.value] : [],
            )
            // One place per write this connection still owes, taken at once: two hundred writes are two hundred places on
            // the server's own count, not one after the other as they finish.
            const room = Math.min(
              still.length,
              yield* Ref.get(options.finishing.outliving).pipe(Effect.map(count => Math.max(0, options.finishing.limit - count))),
            )
            if (room > 0) yield* Ref.update(options.finishing.outliving, count => count + room)
            // Past the limit there is no place left for them: they end with the connection, as every call did before.
            yield* Effect.forEach(still.slice(room), fiber => Fiber.interrupt(fiber), { discard: true, concurrency: 'unbounded' })
            if (room > 0)
              yield* Effect.forEach(still.slice(0, room), fiber => Fiber.await(fiber), { discard: true, concurrency: 'unbounded' }).pipe(
                Effect.ensuring(Ref.update(options.finishing.outliving, count => count - room)),
              )
          }),
        ),
      ),
    )
    const requestOf = (frame: Extract<ClientFrame, { readonly operation: string }>): Request => ({
      operation: frame.operation,
      input: frame.input,
      correlationId: frame.correlationId ?? `${options.connectionId}:${frame.id}`,
      pin: frame.pin,
    })
    const fail = (id: string) => (error: WireError) => send({ _tag: 'Failure', id, error })
    // The server computes every read as before; a client holding the same answer is spared only the bytes.
    const answerConditionally = (options: { readonly id: string; readonly held: string; readonly output: string }) =>
      Effect.flatMap(etagOf(options.output), etag =>
        etag === options.held
          ? outbox.send(`{"_tag":"NotModified","id":${JSON.stringify(options.id)},"etag":${JSON.stringify(etag)}}`)
          : outbox.send(`{"_tag":"Result","id":${JSON.stringify(options.id)},"output":${options.output},"etag":${JSON.stringify(etag)}}`),
      )
    // One payload per element, whatever the connection: the id and cursor are this subscriber's own.
    const element =
      (id: string) =>
      ({ encoded, cursor }: SharedElement) =>
        outbox.join(Frames.encodeElement({ id, output: encoded, cursor }))
    const gates = new Map<string, CreditGate>()
    /** Where a consumer the hub had to drop resumes, or a failure when nothing it was given carried a cursor. */
    const lagged = (frame: Extract<ClientFrame, { readonly _tag: 'Stream' }>, error: StreamConsumerLagged): Effect.Effect<ServerFrame> => {
      if (error.cursor !== null) return Effect.succeed({ _tag: 'Lagged', id: frame.id, cursor: error.cursor })
      const hint = 'Subscribe again; an operation that declares a resume contract (kernel `resume`) is resumed from its last element instead of stopped.'
      const message = 'this subscriber fell behind the shared stream before it received an element it could resume from'
      return Effect.succeed({
        _tag: 'Failure',
        id: frame.id,
        error: new OperationFailed({ operationId: frame.operation, error: encodeStopped(new StreamStopped({ message, hint })), hint }),
      })
    }
    const streamed = (frame: Extract<ClientFrame, { readonly _tag: 'Stream' }>) => {
      const request = requestOf(frame)
      const credit = frame.credit
      const gate = !flow || credit === undefined ? undefined : makeCreditGate(credit)
      if (gate !== undefined) gates.set(frame.id, gate)
      return Effect.gen(function* () {
        // A legacy client cannot resume a dropped stream, so it keeps its own source. It sends no credit and a socket write
        // never waits, so the stream yields after every element: its `Cancel` is read before a fast source runs far ahead.
        if (gate === undefined)
          return yield* whileCredentialHolds(dispatch, frame.operation, options.credentialRecheck, stream(dispatch, request, frame.cursor)).pipe(
            Stream.runForEach(outgoing => Effect.andThen(element(frame.id)(outgoing), Effect.yieldNow)),
            Effect.as<ServerFrame>({ _tag: 'Complete', id: frame.id }),
          )
        const source = sourceOf({
          dispatch,
          request,
          cursor: frame.cursor,
          hub: options.hub,
          credentialRecheck: options.credentialRecheck,
          onFollowing: version >= followingVersion ? send({ _tag: 'Following', id: frame.id }) : Effect.void,
        })
        const ended = flowControlled({ source, gate, buffer: options.streamBuffer, element: element(frame.id) }).pipe(
          Effect.map((result): ServerFrame =>
            result._tag === 'Lagged' ? { _tag: 'Lagged', id: frame.id, cursor: result.cursor } : { _tag: 'Complete', id: frame.id },
          ),
        )
        return yield* Effect.catchTag(ended, 'StreamConsumerLagged', error => lagged(frame, error)).pipe(
          Effect.ensuring(Effect.sync(() => gates.get(frame.id) === gate && gates.delete(frame.id))),
        )
      })
    }
    const admit = (frame: Extract<ClientFrame, { readonly operation: string }>, ifNoneMatch?: string) =>
      Effect.flatMap(FiberMap.size(running), size =>
        size >= options.limits.maxInFlight ? fail(frame.id)(tooManyInFlight(frame.operation, options.limits.maxInFlight)) : start(frame, ifNoneMatch),
      )
    // Joined calls start one by one on a fiber of their own, giving way after each: what arrives meanwhile (a message
    // page, a change, a Cancel) is read between two of them instead of after the last.
    const joined = yield* Queue.unbounded<{ readonly id: string; readonly calls: ReadonlyArray<JoinedCall> }>()
    const unstarted = new Set<string>()
    const join = (message: Extract<ClientFrame, { readonly _tag: 'Joined' }>) =>
      Effect.gen(function* () {
        const calls: Array<JoinedCall> = []
        for (const encoded of message.calls) {
          const decoded = decodeJoinedCall(encoded)
          if (Result.isFailure(decoded)) {
            yield* unreadable(encoded, decoded.failure)
            continue
          }
          const call = decoded.success
          if (unstarted.size >= options.limits.maxInFlight) {
            yield* fail(call.id)(tooManyInFlight(call.operation, options.limits.maxInFlight))
            continue
          }
          unstarted.add(call.id)
          calls.push(call)
        }
        yield* Queue.offer(joined, { id: message.id, calls })
        filled.openUnsafe()
      })
    /** A joined call that does not decode is refused by its own id when it has one, so its caller is not left waiting. */
    const unreadable = (encoded: Schema.Json, error: Schema.SchemaError) =>
      Option.match(decodeCallHead(encoded), {
        onNone: () => send(protocolError(error)),
        onSome: call => fail(call.id)(new InvalidInput({ operationId: call.operation, by: 'transport', message: error.message })),
      })
    /** Starts one message whole, answering `Taken`, as the loop always did. */
    const startWhole = (message: { readonly id: string; readonly calls: ReadonlyArray<JoinedCall> }) =>
      Effect.forEach(
        message.calls,
        call =>
          // Cancelled before it started: nothing runs and nothing is answered, as for any cancelled call.
          unstarted.delete(call.id) ? Effect.andThen(admit(call, call._tag === 'Invoke' ? call.ifNoneMatch : undefined), Effect.yieldNow) : Effect.void,
        { discard: true },
      ).pipe(Effect.andThen(send({ _tag: 'Taken', id: message.id })))
    // The loop takes a message only in the step that starts it (`takeUnsafe` + start, uninterruptible): a `take` whose fiber
    // is interrupted as it resumes would carry the message out of the queue and lose it, where the close below reads the
    // queue but cannot see it. Waiting for work is a latch, which loses nothing when it is interrupted.
    const filled = yield* Latch.make(false)
    const draining = yield* Effect.gen(function* () {
      yield* filled.await
      yield* Effect.uninterruptible(
        Effect.suspend(() => {
          const next = Queue.takeUnsafe(joined)
          // Shut in this same step, never one step later: an offer that lands in between opens the latch, and a close after
          // it would shut the latch over a message nobody takes until the next one arrives.
          if (next === undefined || Exit.isFailure(next)) {
            filled.closeUnsafe()
            return Effect.void
          }
          return startWhole(next.value)
        }),
      )
    }).pipe(Effect.forever, Effect.forkScoped)
    const handle = (frame: ClientFrame, raw: string) =>
      Match.valueTags(frame, {
        Hello: () => send({ _tag: 'ProtocolError', message: 'already authenticated; Hello is only valid as the first frame' }),
        Credit: credit => Effect.sync(() => gates.get(credit.id)?.grant(credit.n)),
        Cancel: cancel => (unstarted.delete(cancel.id) ? Effect.void : FiberMap.remove(running, cancel.id)),
        Ping: ping => send({ _tag: 'Pong', id: ping.id }),
        Invoke: invoke => admit(invoke, raw.includes('"ifNoneMatch"') ? Option.getOrUndefined(conditionalFields(raw))?.ifNoneMatch : undefined),
        Stream: stream => admit(stream),
        Joined: join,
      })
    /**
     * A write's own session: the same `source` and the same `connection` object (a plugin compares both by identity), current
     * while the connection is, or while this very call still runs. Once the call ended and the caller left, it refuses,
     * whatever operation is asked for. Everything else is the connection's own session, which is strict as it always was.
     */
    const callSession = (callId: string) =>
      liveSession({
        dispatch: starting,
        authenticate,
        source: options.authenticate,
        token: opening.token,
        connection,
        local: options.local,
        running: () => writing.has(callId),
      })
    const start = (frame: Extract<ClientFrame, { readonly operation: string }>, ifNoneMatch: string | undefined) => {
      // Neither a defect nor an interrupt matches `onFailure`: unanswered, the caller of a read or a stream waits for good.
      const answered = (cause: Cause.Cause<WireError>) =>
        Cause.hasDies(cause)
          ? socketDefect({ operationId: frame.operation, kind: frame._tag === 'Invoke' ? 'invoke' : 'stream', cause })
          : Cause.hasInterruptsOnly(cause)
            ? socketInterrupted(frame.operation)
            : Effect.failCause(cause)
      const run = (dispatch: Dispatch) =>
        frame._tag === 'Invoke'
          ? invoke(dispatch, requestOf(frame)).pipe(
              Effect.flatMap(output => {
                if (version >= plainFingerprintVersion || frame.operation !== 'operations.contracts') return Effect.succeed(output)
                return Option.match(readManifest(output), {
                  onNone: () => Effect.succeed(output),
                  onSome: manifest => ContractFingerprint.inManifest(manifest, version),
                })
              }),
              Effect.catchCause(answered),
              Effect.matchEffect({
                onSuccess: output =>
                  ifNoneMatch === undefined
                    ? send({ _tag: 'Result', id: frame.id, output })
                    : answerConditionally({ id: frame.id, held: ifNoneMatch, output: JSON.stringify(output) ?? 'null' }),
                onFailure: fail(frame.id),
              }),
            )
          : streamed(frame).pipe(Effect.catchCause(answered), Effect.matchEffect({ onSuccess: send, onFailure: fail(frame.id) }))
      const traced = (effect: Effect.Effect<void>) =>
        tracking === undefined
          ? effect
          : tracked(
              tracking,
              { requestId: frame.id, operation: frame.operation, kind: frame._tag === 'Invoke' ? 'invoke' : 'stream', input: frame.input },
              effect,
            )
      return Effect.gen(function* () {
        const write = frame._tag === 'Invoke' ? yield* mutationOf(options.kernel, frame.operation) : false
        // The owner ended this session, or the caller left and this is a read or a stream: nothing runs, as before.
        if (connection.ended || (connection.active === false && !write)) return
        if (!write) return yield* FiberMap.run(running, frame.id, traced(run(dispatch)))
        writing.add(frame.id)
        // A write carries its own session, and one more look at the owner's end after `exposed`: the admission window is
        // long enough for a disconnect to land in, and a call that already runs may still finish afterwards.
        const own: Dispatch = {
          ...dispatch,
          ...(dispatch.session === undefined ? {} : { session: callSession(frame.id) }),
          beforeRun: Effect.suspend(() => (connection.ended ? Effect.fail(sessionEnded(frame.operation)) : Effect.void)),
        }
        yield* FiberMap.run(running, frame.id, traced(run(own)).pipe(Effect.onExit(() => Effect.sync(() => writing.delete(frame.id)))))
      })
    }
    const oversized = (raw: string, bytes: number) => {
      const head = requestHead.exec(raw.slice(0, 1024))
      const limit = options.limits.maxFrameBytes
      if (head === null) return send({ _tag: 'ProtocolError', message: `a ${bytes}-byte frame exceeds this server's ${limit}-byte limit and was dropped` })
      const [, id = '', operation = ''] = head
      return fail(unescaped(id))(frameTooLarge({ operation: unescaped(operation), bytes, limit }))
    }
    const receive = (raw: string) => {
      const bytes = frameBytes(raw, options.limits.maxFrameBytes)
      if (bytes > options.limits.maxFrameBytes) return oversized(raw, bytes)
      return decodeClientFrame(raw).pipe(Effect.matchEffect({ onSuccess: frame => handle(frame, raw), onFailure: error => send(protocolError(error)) }))
    }
    // A frame in hand is handled whole, even when the socket ends while the read loop holds it: a write among these frames
    // was received, so it is the server's to admit (`the finalizer above` waits for what it started).
    const whole = (raw: string) => Effect.uninterruptible(receive(raw))
    yield* Effect.forEach(opening.rest, whole, { discard: true })
    yield* pull.pipe(
      Effect.flatMap(frames => Effect.forEach(frames, whole, { discard: true })),
      Effect.forever,
      Effect.raceFirst(Deferred.await(disconnected)),
    )
  }).pipe(
    // A closed socket is how a connection ends normally.
    Effect.catchTag('SocketError', error => (isSocketClosed(error) ? Effect.void : Effect.fail(error))),
    Effect.scoped,
    Effect.withSpan('connection serve', { attributes: { connection: options.connectionId } }),
  )

/**
 * Serves the frame protocol on one socket that is already open, such as a decrypted relay channel or an in-memory pipe.
 * The same first-frame authentication, exposure and dispatch as a WebSocket upgrade; ends when the socket closes.
 */
export const serveSocket = Effect.fn('transport socket serve')(function* (options: {
  readonly socket: Socket.Socket
  readonly connectionId: string
  readonly expose: Exposure
  readonly helloTimeout?: Duration.Input | undefined
  readonly credentialRecheck?: Duration.Input | undefined
  readonly protocol?: ProtocolRange | undefined
  readonly streamBuffer?: number | undefined
  readonly maxFrameBytes?: number | undefined
  readonly maxInFlight?: number | undefined
  readonly connections?: ConnectionRegistry | undefined
  /** The relay channel's peer, when the socket came from a relay or a proxy rather than a direct WebSocket upgrade. */
  readonly remoteAddress?: string | undefined
  /** Whether the socket came from this machine (`onThisMachine`); a relay or a pipe says nothing. */
  readonly local?: boolean | undefined
  readonly transport?: SessionTransport | undefined
}) {
  const kernel = yield* Kernel
  const authenticate = yield* Authenticate
  const streamBuffer = options.streamBuffer ?? defaultStreamBuffer
  // One socket on its own: it shares its streams with nobody, but the path stays the same as a listening server's.
  const hub = yield* makeStreamHub({ buffer: streamBuffer })
  const finishing: Finishing = { outliving: yield* Ref.make(0), limit: limitsOf(options).maxInFlight }
  const joinWindow = yield* JoinWindow
  yield* serveConnection({
    socket: options.socket,
    connectionId: options.connectionId,
    kernel,
    authenticate,
    exposure: options.expose,
    helloTimeout: options.helloTimeout ?? Duration.seconds(10),
    credentialRecheck: options.credentialRecheck ?? Duration.seconds(15),
    protocol: options.protocol ?? supportedProtocol,
    streamBuffer,
    limits: limitsOf(options),
    joinWindow,
    hub,
    finishing,
    connections: options.connections,
    remoteAddress: options.remoteAddress,
    local: options.local,
    transport: options.transport,
  })
})

const encodeWireError = Schema.encodeSync(WireError)

/**
 * A defect never leaves this server as text: the caller gets the id to quote, and the cause (a stack, a path, a secret in
 * a message) is logged here once, under that id. A typed failure keeps its own encoding and status.
 */
const defectAnswer = Effect.fn('defect answer')(function* (cause: Cause.Cause<unknown>) {
  const correlationId = yield* defectCorrelationId
  yield* Effect.logError('http invoke defect', { correlationId }, cause)

  return toJsonResponse(
    500,
    encodeHttpWireError(
      new InternalError({ correlationId, message: 'the server failed unexpectedly', hint: `Run notre traces get ${correlationId} on the server` }),
    ),
  )
})

/**
 * The socket's answer to a defect in an invoke, or in a stream with a source of its own (a shared one is answered by its
 * hub): the same `InternalError` the HTTP caller reads, inside the wire's `OperationFailed`, so the call ends at once
 * instead of leaving its caller waiting on a reply that never comes (a paired server whose output did not encode hung its
 * caller until that caller's own timeout).
 */
const socketDefect = Effect.fn('socket defect')(function* (options: {
  readonly operationId: string
  readonly kind: 'invoke' | 'stream'
  readonly cause: Cause.Cause<WireError>
}) {
  const operationId = options.operationId
  const correlationId = yield* defectCorrelationId
  yield* Effect.logError(`socket ${options.kind} defect`, { operationId, correlationId }, options.cause)
  const hint = `Run notre traces get ${correlationId} on the server`
  return yield* Effect.fail(
    new OperationFailed({
      operationId,
      error: encodeHttpWireError(new InternalError({ correlationId, message: 'the server failed unexpectedly', hint })),
      hint,
    }),
  )
})

/**
 * The socket's answer to a call something on the server interrupted, such as a fiber it joined or a scope that closed
 * under it. An interrupt-only cause matches neither branch of the answer, so without this the caller waited for good. A
 * client `Cancel` interrupts the call's own fiber, which stops this answer before it is sent: the caller asked for none.
 */
const socketInterrupted = (operationId: string) => {
  const hint = 'Call it again; the server stopped this call before it finished.'
  return Effect.fail(new OperationFailed({ operationId, error: encodeStopped(new StreamStopped({ message: 'the server interrupted this call', hint })), hint }))
}

const statusOf = (error: WireError): number =>
  Match.valueTags(error, {
    OperationDenied: () => 403,
    ApprovalRequired: () => 403,
    InvalidInput: () => 400,
    ResolutionError: () => 404,
    PlanDrift: () => 409,
    OperationFailed: () => 422,
  })

/**
 * Whether a call reached us from a page on this machine, by the one rule (`onThisMachine`): an upgrade and a `POST
 * /invoke` both ask it, and the bar's Open in <app> reads the same answer (`terminal.apps`), so a button is drawn exactly
 * where the call would be accepted. The machine's addresses and name come from the entry point that knows them
 * (`TransportOptions.machine`), so this entry stays free of anything Node-only; without it nothing is known, and an
 * operation that needs to know refuses.
 */
const sameMachine =
  (read: (() => Effect.Effect<TransportMachine>) | undefined): ((upgrade: Upgrade) => Effect.Effect<boolean | undefined>) =>
  upgrade =>
    read === undefined ? Effect.succeed(undefined) : Effect.map(read(), known => onThisMachine(upgrade, known))

const bearer = (header: string | undefined): string | undefined => (header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined)

const toJsonResponse = (status: number, body: unknown) => HttpServerResponse.jsonUnsafe(body, { status })

const RequestBody = Schema.fromJsonString(Schema.Unknown)

const invokePrefix = '/invoke/'

/** Webhooks and other HTTP-only participants call unary operations with `POST /invoke/<operation id>` and a bearer token. */
const serveHttp = (options: {
  readonly request: HttpServerRequest.HttpServerRequest
  readonly kernel: KernelShape
  readonly authenticate: Authenticate['Service']
  readonly exposure: Exposure
  readonly maxBodyBytes: number
  readonly connections?: ConnectionRegistry | undefined
  /** Whether the call came from this machine (`onThisMachine`), as the app built it from `machine`. */
  readonly here: (upgrade: Upgrade) => Effect.Effect<boolean | undefined>
}) =>
  Effect.gen(function* () {
    const request = options.request
    const path = request.url.split('?')[0] ?? ''
    if (request.method !== 'POST' || !path.startsWith(invokePrefix)) {
      return toJsonResponse(404, { _tag: 'NotFound', message: 'POST /invoke/<operation id> with a JSON body, or open a WebSocket' })
    }
    const operation = path.slice(invokePrefix.length)
    const token = bearer(request.headers.authorization)
    if (token === undefined) return yield* new Unauthenticated({ reason: 'send Authorization: Bearer <token>' })
    const authenticated = yield* options.authenticate.authenticate(token, { host: request.headers.host })
    const correlationId = request.headers['x-correlation-id'] ?? `http:${SecureRandom.uuidV4Unsafe()}`
    const remoteAddress = Option.getOrUndefined(request.remoteAddress)
    const client = clientOf(request.headers['x-notrecode-client'])
    const text = yield* bodyText(request).pipe(
      withBodyLimit(ByteSize.bytes(options.maxBodyBytes)),
      Effect.catch(() => Effect.fail(frameTooLarge({ operation, bytes: undefined, limit: options.maxBodyBytes }))),
    )
    const input = yield* Schema.decodeUnknownEffect(RequestBody)(text).pipe(
      Effect.mapError(
        error =>
          new InvalidInput({
            operationId: operation,
            by: 'transport',
            message: `the body must be JSON: ${error.message}`,
            hint: 'Send the operation input as a JSON request body.',
          }),
      ),
    )
    const handle = options.connections?.touchHttp({
      key: httpClientKey({ participant: authenticated.participant.id, remoteAddress, client }),
      transport: 'http',
      participant: authenticated.participant,
      client,
      remoteAddress,
      login: authenticated.login,
    })
    const claim = CallerClaims.of({ url: request.url, authenticated })
    if (Result.isFailure(claim)) return yield* CallerClaims.refused(operation, claim.failure)
    const claimed = Option.getOrUndefined(claim.success)
    const starting: Dispatch = { kernel: options.kernel, exposure: options.exposure, authenticated, claimed, client }
    const dispatch: Dispatch =
      claimed === undefined
        ? {
            ...starting,
            session: liveSession({
              dispatch: starting,
              authenticate: options.authenticate,
              token,
              local: yield* options.here({ peer: remoteAddress, headers: request.headers }),
            }),
          }
        : starting
    // POST /invoke carries no options envelope, so an HTTP call runs current behavior: a durable caller pins over the frames.
    const run = invoke(dispatch, { operation, input, correlationId, pin: undefined })
    const output = yield* handle === undefined ? run : tracked(handle, { requestId: correlationId, operation, kind: 'invoke', input }, run)

    return toJsonResponse(200, output)
  }).pipe(
    Effect.catchTag('Unauthenticated', error => Effect.succeed(toJsonResponse(401, { _tag: 'Unauthenticated', reason: error.reason }))),
    Effect.catch(error => Effect.succeed(toJsonResponse(statusOf(error), encodeWireError(error)))),
    Effect.catchCause(defectAnswer),
    Effect.withSpan('http invoke'),
  )

/**
 * The transport as a platform-neutral HTTP app: WebSocket upgrades speak the frame protocol, `POST /invoke/<id>` runs
 * unary operations. Mount it on any `HttpServer`; `serve` binds it on Node.
 */
export const makeTransportApp = Effect.fn('transport app')(function* (options: TransportOptions) {
  const kernel = yield* Kernel
  const authenticate = yield* Authenticate
  const helloTimeout = options.helloTimeout ?? Duration.seconds(10)
  const credentialRecheck = options.credentialRecheck ?? Duration.seconds(15)
  const streamBuffer = options.streamBuffer ?? defaultStreamBuffer
  // Every connection of this server shares one hub, so N watchers of one stream read it once.
  const hub = yield* makeStreamHub({ buffer: streamBuffer })
  // And one hold on the writes their callers left: a client that connects and leaves again cannot pile up more than this
  // server's `maxInFlight` of them, however many connections it opens.
  const finishing: Finishing = { outliving: yield* Ref.make(0), limit: limitsOf(options).maxInFlight }
  const joinWindow = yield* JoinWindow
  const hereOf: (upgrade: Upgrade) => Effect.Effect<boolean | undefined> = sameMachine(options.machine)

  let nextConnection = 0
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const path = request.url.split('?')[0] ?? ''
    if (options.health === true && request.method === 'GET' && path === '/health') {
      const proof = options.healthSecret === undefined ? undefined : yield* HealthProof.answer(options.healthSecret, request.url)

      const build = options.build === undefined || options.build === '' ? {} : { build: options.build }

      return toJsonResponse(200, proof === undefined ? { status: 'ok', ...build } : { status: 'ok', ...build, proof })
    }
    if (request.headers.upgrade?.toLowerCase() !== 'websocket')
      return yield* serveHttp({
        request,
        kernel,
        authenticate,
        exposure: options.expose,
        maxBodyBytes: limitsOf(options).maxFrameBytes,
        connections: options.connections,
        here: hereOf,
      })
    const socket = yield* request.upgrade
    yield* serveConnection({
      socket,
      connectionId: `c${++nextConnection}`,
      kernel,
      authenticate,
      exposure: options.expose,
      helloTimeout,
      credentialRecheck,
      protocol: options.protocol ?? supportedProtocol,
      streamBuffer,
      limits: limitsOf(options),
      joinWindow,
      hub,
      finishing,
      connections: options.connections,
      remoteAddress: Option.getOrUndefined(request.remoteAddress),
      local: yield* hereOf({ peer: Option.getOrUndefined(request.remoteAddress), headers: request.headers }),
      transport: 'websocket',
      host: request.headers.host,
      url: request.url,
    })

    return HttpServerResponse.empty()
  })
})
