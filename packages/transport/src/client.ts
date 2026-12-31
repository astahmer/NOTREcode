import { Codecs } from '@notrecode/kernel/codecs'
import { InvalidInput, type InvokeError, type OperationFailed, type ResolutionError, type WireError } from '@notrecode/kernel/errors'
import { errorHints } from '@notrecode/kernel/hints'
import { type Participant } from '@notrecode/kernel/invocation'
import { type GenerationInfo, type PinRef } from '@notrecode/kernel/kernel-service'
import { type AnyOperation, defineOperation, type OperationDef, type StreamKind, type UnaryKind } from '@notrecode/kernel/operation'
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Latch,
  Match,
  Option,
  Predicate,
  PubSub,
  Queue,
  Record,
  Schedule,
  Schema,
  type Scope,
  Stream,
  SubscriptionRef,
} from 'effect'
import { Socket } from 'effect/socket'
import type { ContractDrift } from './contract-documents.ts'
import { ContractCompiler, ContractFingerprint, type LoadCode } from './contracts.ts'
import { Disconnected, ProtocolError, Unauthenticated } from './errors.ts'
import type { Departure, MakeReadLine, ReadLine } from './read-line.ts'
import { Reconnect } from './reconnect.ts'
import type { SyncProbe } from './sync-probe.ts'
import type { SyncSnapshot } from './sync-snapshot.ts'
import {
  type ClientFrame,
  type ClientInfo,
  type ContractFingerprints,
  decodeServerFrame,
  encodeClientFrame,
  flowControlVersion,
  InternalError,
  joinedCallsVersion,
  joinedEnvelope,
  type ProtocolRange,
  type ServerFrame,
  supportedProtocol,
} from './protocol.ts'
import { framesOf } from './frames.ts'

export { Disconnected, ProtocolError, Unauthenticated } from './errors.ts'
export { ClientInfo } from './protocol.ts'

/** What a remote call can fail with besides the operation's own error. */
export type ClientError = InvokeError | Disconnected | Unauthenticated | ProtocolError

export type ConnectionStatus = 'connected' | 'reconnecting' | 'closed'

/** The reconnect attempt waiting out its delay after a drop: its number (1 for the first retry) and when it dials (epoch ms). */
export interface NextAttempt {
  readonly attempt: number
  readonly at: number
  /** The server answered and refused the token, and the renewal had no other one: a page offers its reload. */
  readonly refused: boolean
}

export interface RequestOptions {
  readonly correlationId?: string
  /**
   * The behavior this call runs on (`InvokeOptions.pin`), sent to the server with the request: what a durable run
   * resumes with, so a plugin swap between two of its steps does not change what it does. A pin the server no longer
   * holds fails with `PlanDrift`, as it does locally.
   */
  readonly pin?: PinRef
  /**
   * `invokeById` only: the caller vouches the operation is a read (`kind: 'query'`), as a typed `invoke` knows from its
   * contract. Identical calls in flight then share one request, and the call does not end other joins as a write does.
   */
  readonly readOnly?: boolean
  /**
   * `invokeById` with `readOnly` only: keep the answer for `remembered`, so a view mounted again (a tab or panel switch)
   * draws what it last read at once while it reads again. Kept for the page's life, the newest 128 calls.
   */
  readonly remember?: boolean
  /**
   * A read only: an answer this client got for the same operation and input less than `maxAge` milliseconds ago, and no
   * write that can change it since, is returned without asking the server, so several views of one page walk it once.
   * The answer is kept as `remember` keeps it. Absent, the call always asks the server.
   */
  readonly maxAge?: number
  /**
   * A read with `readOnly` or a query: its answer is reused by every later identical read that also asks to keep, until an
   * `invalidate` names the operation or a write that declares it. A page nobody changes (a thread's older messages) is
   * then read once per tab, whatever the number of renders, seeks or views. Kept for the page's life, the newest 128.
   */
  readonly keep?: boolean
  /**
   * A shared read only: it ends on the server as soon as its last caller gives up, not after `abandonedReadGrace`. For a
   * read ended because another one matters more, such as the page beside the window when the reader jumps away.
   */
  readonly letGo?: boolean
  /**
   * `invokeById` without `readOnly` only: the reads this write can change (`OperationDef.invalidates`), so the reads in
   * flight for every other operation keep being shared. Absent, the write ends them all.
   */
  readonly invalidates?: ReadonlyArray<string>
}

/** The server ended a stream because its consumer fell behind; the client resubscribes after `cursor`. */
export interface StreamLag {
  readonly cursor: string
}

export interface StreamOptions extends RequestOptions {
  /** Runs when the consumer reaches a lag, just before the client resubscribes from the lag's cursor. */
  readonly onLagged?: (lag: StreamLag) => Effect.Effect<void>
  /**
   * A snapshot-style feed (a snapshot, then changes to it): a subscriber that joins a shared stream late first gets what
   * it already sent. Off by default, because a change feed's past events are not news to a late subscriber: it opens
   * its own stream once the shared one has sent anything. `'latest'` is a feed whose every element is the whole state
   * (each a full snapshot): a late subscriber gets only the last one, and the stream keeps taking newcomers however long
   * it runs, where `true` replays up to `shareHistory` elements and then takes none.
   */
  readonly replay?: boolean | 'latest'
  /**
   * Keeps the stream open for `duration` after its last reader leaves, so a view mounted again under the same `key` (a
   * panel's id) reads on from where the last reader stopped, what arrived meanwhile included, with no new request.
   * The request underneath is still shared with readers that do not linger. Off by default: a stream that holds
   * something for the person (presence on `messages.watch`) outlives its view while it lingers.
   */
  readonly linger?: { readonly key: string; readonly duration: Duration.Input }
  /**
   * A change feed read by position (an operation with `resume` whose stream starts with no snapshot, as `agent.events`):
   * the readers of one input share a request wherever each begins. `after` is the cursor this reader begins after, and
   * without it the reader begins now. A reader that names the cursor the request began after gets what it already sent;
   * any other joins it only before its first element, or at any moment with `late`: a reader that wants what happens from
   * now on, which the request in flight brings. A reader the request cannot serve opens its own, so none misses an element.
   * An operation without `resume` takes `late` alone: a signal that opens with no event (`inbox.changes`), whose late
   * reader joins whatever request for the same input is open, a plain reader's too.
   */
  readonly follow?: { readonly after?: string | undefined; readonly late?: boolean }
}

/** A guess at what one read answers once a write succeeds: `update` maps its last answer to the expected one. */
interface Overlay {
  readonly update: OptimisticPatch['update']
  /** `writes` once its write succeeded; infinite while the write runs. */
  settledAt: number
}

interface OptimisticPatch {
  readonly operation: string
  readonly input: Schema.Json
  readonly update: (answer: Schema.Json | undefined) => Schema.Json | undefined
}

/** What the client holds unconsumed right now: open streams and the elements queued across them. */
export interface Backlog {
  readonly streams: number
  readonly queued: number
}

export interface TransportClient {
  /** Who the server authenticated this token as. */
  readonly participant: Participant
  /**
   * Waits while reconnecting. A query (or an `idempotent` operation) in flight when the connection drops is sent again once it
   * is back; any other call fails with `Disconnected`: it may have run.
   */
  readonly invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: NoInfer<I>, options?: RequestOptions) => Effect.Effect<O, E | ClientError>
  /**
   * Calls an operation by id with already encoded JSON, for a caller that holds no contract module (a plugin's UI page).
   * No client-side contract check or decoding: the server decodes the input, checks exposure and encodes the output,
   * as for every call.
   */
  readonly invokeById: (operation: string, input: Schema.Json, options?: RequestOptions) => Effect.Effect<Schema.Json, WireError | ClientError>
  /**
   * The last answer an `invokeById` call with `remember` got for this operation and input, or `undefined`. It may be
   * stale, a write included: a view draws it while it reads again, never instead of reading. Absent on a client that
   * remembers nothing (a scene, a playback).
   */
  readonly remembered?: (operation: string, input: Schema.Json) => Schema.Json | undefined
  /**
   * Drops the answers matching these operations (or `prefix.*` patterns) from memory, so the next read of each asks the
   * server. For a view that knows what changed without a write of its own naming it: a thread's `messages.watch` sent a
   * new message, so that thread's `messages.list` pages are stale. Nothing else changes: joins in flight stay shared.
   * `where` narrows it to the reads whose input holds each of these fields (`{ thread }`): another thread's pages stay.
   */
  readonly invalidate?: (options: { readonly operations: ReadonlyArray<string>; readonly where?: InvalidateWhere }) => Effect.Effect<void>
  /** Drops what this client keeps on the device: the participant signed out of it. Absent on a client that keeps nothing there. */
  readonly forget?: Effect.Effect<void>
  /**
   * Survives reconnects: the client resubscribes with the `cursor` of the last element it received, so an operation
   * that supports resume continues without gaps or duplicates. One that does not restarts from its input.
   */
  readonly stream: <I, O, E>(operation: OperationDef<I, O, E, StreamKind>, input: NoInfer<I>, options?: StreamOptions) => Stream.Stream<O, E | ClientError>
  /**
   * What a view shows for one read: the last answer a `remember` call kept, with every pending `optimistic` patch on
   * top, then every change to it; `undefined` until something answered. Absent on a client that remembers nothing.
   */
  readonly watch?: (operation: string, input: Schema.Json) => Stream.Stream<Schema.Json | undefined>
  /**
   * Shows `patches` at once in every `watch` of their reads while `write` runs. A failure takes them back; a success
   * keeps each until a read sent after it answers, so the view never flashes the value from before the write. An answer
   * that arrives meanwhile is drawn under the patches, never over them.
   */
  readonly optimistic?: <A, E, R>(options: {
    readonly patches: ReadonlyArray<OptimisticPatch>
    readonly write: Effect.Effect<A, E, R>
  }) => Effect.Effect<A, E, R>
  /** The server's current kernel generation, then every change. */
  readonly generations: Stream.Stream<GenerationInfo>
  /**
   * Each subscription of this client from the moment the server hears its every change, again after each reconnect: an
   * answer read before it may miss a change nobody was told of. Absent on a client without a server.
   */
  readonly following?: Stream.Stream<{ readonly operation: string; readonly input: Schema.Json }>
  readonly status: Stream.Stream<ConnectionStatus>
  /** The reconnect attempt waiting out its delay, then every change; `undefined` while connected or dialing. */
  readonly nextAttempt: Stream.Stream<NextAttempt | undefined>
  /** Dials now instead of waiting out the current reconnect delay; nothing while connected. */
  readonly retryNow: Effect.Effect<void>
  /** The protocol version negotiated with the server on the current (or last) connection. */
  readonly protocol: Effect.Effect<number>
  /** Elements received and not yet consumed: bounded by `streamWindow` per stream. */
  readonly backlog: Effect.Effect<Backlog>
  /**
   * Every read the page holds now, from memory only: it sends nothing, so an inspector reading it adds no traffic.
   * `connect` never sets it: the page that passed a `probe` hands on its `SyncProbe.inspect`.
   */
  readonly inspect?: Effect.Effect<SyncSnapshot> | undefined
}

/**
 * The key fields an `invalidate` narrows to: a read is dropped only when its input holds every one of them. `{ above: n }`
 * holds for an input whose field is absent or a number over `n`: a history page that ends below a new item's position
 * (a `desc` page's `cursor`) cannot hold it, so it is kept.
 */
export type InvalidateWhere = Readonly<Record<string, string | number | boolean | null | { readonly above: number }>>

type ContractComparison = Pick<typeof import('./contract-compat.ts'), 'compareServed'>

export interface ConnectOptions {
  readonly token: string
  /** Shown every frame and the client's maps, for its `inspect` (`syncProbe` from `./sync-probe`). Default: none. */
  readonly probe?: SyncProbe | undefined
  /**
   * Asked when the server refuses the token on a reconnect, never on the first dial: a server that replaced the one this
   * client first reached (`notre serve --restart`) may hand out per-process credentials, such as the loopback page's
   * `/web/local` token. `Some` dials again with the new token, and streams resume from their cursors as after any drop;
   * `None` ends the client as a refusal does without it. The refused token again is asked for anew after each reconnect
   * delay, for as long as the client lives, and `nextAttempt` says `refused` meanwhile.
   */
  readonly renewToken?: Effect.Effect<Option.Option<string>>
  /**
   * Asked before every reconnect opens its socket, never on the first dial: another program can have taken the address of
   * a server that went away. `Some` is the token for the server that just proved who it is; `None` sends nothing, and the
   * client asks again after its reconnect delay. Without it a reconnect sends the token it has.
   */
  readonly provenToken?: Effect.Effect<Option.Option<string>>
  /** What this client is, for the server's opt-in connection registry. Self-reported: it labels the session, grants nothing. */
  readonly client?: ClientInfo | undefined
  /** Delay between reconnect attempts. Default: `Reconnect.pauses`, forever. */
  readonly reconnect?: Schedule.Schedule<unknown>
  readonly openTimeout?: Duration.Input
  /** Protocol versions this client speaks. Default: every version this package implements (`supportedProtocol`). */
  readonly protocol?: ProtocolRange
  /**
   * Elements one stream may hold unconsumed. On protocol 2 it is the credit the server gets; on protocol 1 a stream
   * that overruns it is cancelled and resumed from its cursor (or fails when it has none). Default 64.
   */
  readonly streamWindow?: number
  /**
   * Notices a server that stopped answering while its socket stays open (a frozen or suspended process): after
   * `interval` with no frame the client sends `Ping`, and when `timeout` passes with nothing after it, it drops the
   * connection and reconnects, so `status` reads `reconnecting`. Default: off.
   */
  readonly heartbeat?: { readonly interval: Duration.Input; readonly timeout: Duration.Input }
  /**
   * Reads whose answer only a new kernel generation changes (operation ids or `prefix.*`: `ui.contributions`,
   * `plugins.list`…): every view reads each input once per generation, and again after a reload, a reconnect to another
   * server, or a write this client sends that can change it. Naming one vouches it is a read, as `readOnly` does for a
   * call by id.
   */
  readonly catalogs?: ReadonlyArray<string>
  /**
   * Sends reads and subscriptions joined, one message under way at a time, so a page that opens with a hundred of them
   * does not hold back what a person waits for. Calls that change something always leave at once, and so do the reads
   * `exceptReads` names (operation ids or `prefix.*`). `grace` is how long the next message waits for the server's word
   * that it took the last (default 2 seconds). A server below protocol 3 gets every call on its own. Default: off.
   * `line` is `makeReadLine` of `@notrecode/transport/read-line`: a client that joins nothing does not download it.
   */
  readonly joinReads?: { readonly line: MakeReadLine; readonly exceptReads: ReadonlyArray<string>; readonly grace?: Duration.Input }
  /** Loads the schema comparison a drifted contract needs. Default: this package's own module, imported on first use. */
  readonly comparison?: () => Promise<ContractComparison>
  /** Loads the code that fingerprints a contract. Default: one try; a page passes `chunkTries` from `./chunk-tries`. */
  readonly loadCode?: LoadCode
}

type RequestFrame = Extract<ClientFrame, { readonly operation: string }>

interface Connection {
  readonly send: (frame: ClientFrame) => Effect.Effect<void, Disconnected>
  /** Sends an `Invoke` or `Stream`, refusing it here when it is larger than the server accepts (protocol 2 limits). */
  readonly request: (frame: RequestFrame, departure: Departure) => Effect.Effect<void, Disconnected | InvalidInput>
  /** The server started the calls of this joined message (`Taken`). */
  readonly taken: (message: string) => void
  /** Unary calls sent on this connection; they fail when it drops. */
  readonly pending: Map<string, Deferred.Deferred<Schema.Json, WireError | Disconnected>>
  readonly version: number
  /** The server's contract fingerprints for what it exposes to this token (protocol 2); `undefined` skips the check. */
  contracts: ContractFingerprints | undefined
}

type Delivery = { readonly _tag: 'Element'; readonly output: unknown } | { readonly _tag: 'Lagged'; readonly cursor: string }

interface Subscription {
  /** Renewed on every resume after a lag, so a late element of the cancelled request cannot pass for a new one. */
  id: string
  readonly operation: AnyOperation
  readonly input: Schema.Json
  readonly correlationId: string | undefined
  /** The behavior this subscription runs on, kept across reconnects and resumes like its input. */
  readonly pin: PinRef | undefined
  /** Holds at most `window` elements plus one lag marker. */
  readonly queue: Queue.Queue<Delivery, WireError | Unauthenticated | Disconnected | ProtocolError | Cause.Done>
  cursor: string | undefined
  sentOn: Connection | undefined
  done: boolean
  /** Elements in `queue`. */
  queued: number
  /** Elements consumed since the last `Credit`. */
  consumed: number
  /** One element the consumer took is still being processed; its credit is paid only when the next one is asked for. */
  pendingCredit: boolean
  /** Ended by a lag; resubscribes when the consumer reaches the marker. */
  lagged: boolean
  /** The connection on which the server said it follows this request. */
  followingOn: Connection | undefined
}

type SharedError = WireError | ClientError

interface Asked {
  readonly input: Schema.Json
  outdated: boolean
}

/** One request fanned out to identical callers; `history` is `undefined` once it takes no newcomer. */
interface Shared {
  history: Array<unknown> | undefined
  /** `StreamOptions.follow`: the cursor the request began after; `undefined` for a request that is not followed. */
  readonly followed: { readonly after: string | undefined } | undefined
  /** How many sent elements a newcomer may still be handed: `shareHistory` with replay, 0 without. */
  readonly replayable: number
  /** A snapshot feed (`replay: 'latest'`): `history` holds the last element only and never closes. */
  readonly latest: boolean
  readonly listeners: Set<Queue.Queue<unknown, SharedError | Cause.Done>>
  fiber: Fiber.Fiber<void, SharedError> | undefined
  /** `StreamOptions.linger`: how long the request outlives its last listener. */
  readonly linger: Duration.Input | undefined
  /**
   * What arrived while no listener read, for the next one; `undefined` while one reads. A linger timer stops the request
   * only while the array it parked is still there.
   */
  parked: Array<unknown> | undefined
}

/** Whether a followed request in flight brings a new reader everything it asks for (`StreamOptions.follow`). */
const serves = (shared: Shared, follow: NonNullable<StreamOptions['follow']>) =>
  follow.late === true || (shared.history !== undefined && shared.followed?.after === follow.after)

const shareHistory = 128
/** Elements a lingering stream holds for the view mounted again; past it the view opens its own. */
const lingerBacklog = 4096
/**
 * How long a read its last caller gave up stays in flight: a view drawn again cancels its read and asks the same at once,
 * so the new read joins it instead of a Cancel and a new Invoke (live capture 2026-12-20: 96 of 128 `threads.get`).
 */
const abandonedReadGrace = '2 seconds'

/**
 * Every shared read made inside lets go (`RequestOptions.letGo`), whoever builds it. For a caller that gives up a read on
 * purpose and asks again soon (`LiveRead` after a timeout, then a Retry), so the new read is not joined to the lost one.
 */
export const ReadsLetGo = Context.Reference<boolean>('notrecode/transport/ReadsLetGo', { defaultValue: () => false })
/** Answers kept for `remembered`: enough for every view of a page, never the whole session. */
const rememberedAnswers = 128

// Every object's keys sorted, so two callers that build the same input in another order share a key.
const sortedKeys = (_key: string, value: Schema.Json) =>
  Predicate.isObject(value) ? Record.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1))) : value

export const sharingKey = (operation: string, input: Schema.Json) => `${operation}\n${JSON.stringify(input, sortedKeys)}`

/** Whether a read's input holds every key field `where` names; no `where` holds for every read. */
const holds = (input: Schema.Json, where: InvalidateWhere | undefined) =>
  where === undefined ||
  (Schema.is(Schema.JsonObject)(input) &&
    Object.entries(where).every(([field, value]) => {
      const held = input[field]
      return Predicate.isObject(value) ? held === undefined || (typeof held === 'number' && held > value.above) : held === value
    }))

const matches = (operation: string, pattern: string) => (pattern.endsWith('.*') ? operation.startsWith(pattern.slice(0, -1)) : operation === pattern)

/** What an `invalidate` names, for a store outside the client that holds reads too (a device's pages). */
export class Invalidation {
  /** Whether a read's input holds every key field `where` names; no `where` holds for every read. */
  static readonly holds = holds
  /** Whether an operation id is the one a pattern names, or under its `prefix.*`. */
  static readonly matches = matches
}

const invalidValue = (operationId: string) => (error: Schema.SchemaError) =>
  new ProtocolError({ message: `${operationId}: a value does not match the operation's Schema: ${error.message}` })

const invalidInput = (operationId: string) => (error: Schema.SchemaError) =>
  new InvalidInput({ operationId, by: 'client', message: error.message, hint: errorHints.boundaryInput(operationId) })

const decodeMessage = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }))

/**
 * A failure the operation declares no Schema for. With matching contract fingerprints (the handshake's check, which
 * refuses a call whose contracts differ) both sides run the same operation, so the error is the server's own and the
 * hint says where to look; only when the client cannot know (a server that sends no fingerprints) is a version
 * mismatch still a possible cause.
 */
const undeclared = (options: { readonly operationId: string; readonly failure: OperationFailed; readonly contractsMatch: boolean }) => {
  const said = Option.match(decodeMessage(options.failure.error), { onNone: () => '', onSome: error => `: ${error.message}` })
  const message = `${options.operationId} failed with an error it declares no Schema for${said}`
  if (!options.contractsMatch) return new ProtocolError({ message })
  return new ProtocolError({
    message,
    hint: `Both sides run the same contract, so not a version mismatch: retry; if it repeats, see \`notre traces list --operation ${options.operationId} --errors\`.`,
  })
}

const decodeInternalError = Schema.decodeUnknownOption(InternalError)

/** A defect the server redacted to its correlation id: no operation declares it, and its contract is not at fault. */
const serverDefect = (operationId: string, internal: InternalError) =>
  new ProtocolError({
    message: `${operationId} failed on the server: ${internal.message} (correlation ${internal.correlationId})`,
    hint: internal.hint ?? `Run notre traces get ${internal.correlationId} on the server.`,
  })

/** Decodes an operation's own failure with its error Schema, so a remote call fails like a local one. */
const operationError = <E>(operation: { readonly id: string; readonly error?: Schema.Codec<E, unknown> }, failure: OperationFailed, contractsMatch: boolean) =>
  Option.match(decodeInternalError(failure.error), {
    onSome: internal => Effect.fail(serverDefect(operation.id, internal)),
    onNone: () =>
      operation.error === undefined
        ? Effect.fail(undeclared({ operationId: operation.id, failure, contractsMatch }))
        : Schema.decodeUnknownEffect(Codecs.json(operation.error))(failure.error).pipe(
            Effect.mapError(invalidValue(operation.id)),
            Effect.flatMap(Effect.fail),
          ),
  })

const dropped = (message: string) => new Disconnected({ message })

const defaultStreamWindow = 64

const encodedOperations = new WeakSet<AnyOperation>()

/**
 * A JSON-in, JSON-out stand-in for an operation the client knows only by id; the server decodes with the real contract.
 * Its own fingerprint describes `Json`, not the operation, so the contract drift check skips it.
 */
export const encodedOperation = <K extends UnaryKind | StreamKind>(id: string, kind: K) => {
  const operation = defineOperation({ id, kind, input: Schema.Json, output: Schema.Json, error: Schema.Json })
  encodedOperations.add(operation)
  return operation
}

/** The stand-ins `encodedOperation` made. */
export class EncodedOperations {
  /** Whether `operation` is one of them: a call by id, of an operation the caller does not import. */
  static readonly has = (operation: AnyOperation): boolean => encodedOperations.has(operation)
}

const utf8 = new TextEncoder()

const frameTooLarge = (options: { readonly operation: string; readonly bytes: number; readonly limit: number }) =>
  new InvalidInput({
    operationId: options.operation,
    by: 'client',
    message: `the request frame would be ${options.bytes} bytes, over the server's ${options.limit}-byte limit; it was not sent`,
    hint: 'Send a smaller input (pass large content as an artifact or a file reference), or raise server.maxFrameBytes on the server.',
  })

/**
 * Pings a connection that went quiet for `interval`, and fails it with `Disconnected` once a ping went unanswered for
 * `timeout`: a frozen server keeps its socket open, so only silence tells it apart from an idle one. Silence alone never
 * drops it: a check that wakes late would otherwise drop a connection whose pong landed just after the previous check.
 */
const watchdog = (
  heartbeat: NonNullable<ConnectOptions['heartbeat']>,
  send: (frame: ClientFrame) => Effect.Effect<void, Disconnected>,
  lastHeard: () => number,
): Effect.Effect<never, Disconnected> => {
  const interval = Duration.toMillis(Duration.fromInputUnsafe(heartbeat.interval))
  const timeout = Duration.toMillis(Duration.fromInputUnsafe(heartbeat.timeout))
  let pings = 0
  let pingedAt: number | undefined
  const check = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    if (pingedAt !== undefined && lastHeard() >= pingedAt) pingedAt = undefined
    if (pingedAt !== undefined) {
      if (now - pingedAt < timeout) return
      return yield* dropped(`the server left a ping unanswered for ${Math.round((now - pingedAt) / 1000)}s; reconnecting`)
    }
    if (now - lastHeard() < interval) return
    pingedAt = now
    yield* send({ _tag: 'Ping', id: `ping${++pings}` })
  })
  return Effect.forever(Effect.andThen(Effect.sleep(Duration.millis(Math.max(1, Math.min(interval, timeout)))), check))
}

const unexpectedHandshake = (frame: ServerFrame) => Effect.logWarning('unexpected handshake frame on an open connection', frame._tag)

const versionMismatch = (message: string, hint: string) => new ProtocolError({ kind: 'version', message, hint })

/**
 * A participant's connection to a transport server, multiplexing every call by id and reconnecting on its own. The
 * caller provides the `Socket.WebSocketConstructor` (`BrowserSocket.layerWebSocketConstructor` or
 * `NodeSocket.layerWebSocketConstructor`). The token travels in the first frame, so a browser WebSocket works too.
 * Fails with `Unauthenticated` when the token is refused and `Disconnected` when the server cannot be reached; closing
 * the scope disconnects.
 */
export const connect = Effect.fn('client connect')(function* (
  url: string,
  options: ConnectOptions,
): Effect.fn.Return<TransportClient, Disconnected | Unauthenticated | ProtocolError, Scope.Scope | Socket.WebSocketConstructor> {
  const subscriptions = new Map<string, Subscription>()
  const followed = yield* PubSub.unbounded<{ readonly operation: string; readonly input: Schema.Json }>()
  const ready = yield* Latch.make(false)
  const welcomed = yield* Deferred.make<{ readonly participant: Participant }, Disconnected | Unauthenticated | ProtocolError>()
  const generation = yield* SubscriptionRef.make<GenerationInfo | undefined>(undefined)
  // A page's islands often ask the same thing at the same moment, so identical calls share one request: a query in
  // flight, or a subscription. The request runs in the client's scope, so a caller that gives up does not cancel it for
  // the others; the last one to leave does. A newcomer joins only while the request has sent nothing, unless it replays:
  // a query's answer, or a snapshot-style feed (`StreamOptions.replay`), whose late subscriber first gets every element
  // sent so far, up to `shareHistory`. Past that, only a reader that asks from now on (`StreamOptions.follow.late`) joins:
  // any other opens its own. A feed of
  // whole snapshots (`replay: 'latest'`) hands a newcomer its last element only, so it takes newcomers for as long as it runs.
  const queries = new Map<string, Shared>()
  const feeds = new Map<string, Shared>()
  // Map order is insertion order: re-inserting a key on each answer makes the first one the least recently answered.
  // `at` is when the answer arrived, or -Infinity once a write that can change it ran: still drawn, never reused.
  // `generation` is the kernel generation a catalog's answer was asked in (`ConnectOptions.catalogs`).
  // `sent` is `writes` when its read was sent.
  const answers = new Map<
    string,
    { readonly input: Schema.Json; readonly value: Schema.Json; at: number; readonly generation: GenerationInfo | undefined; readonly sent: number }
  >()
  const observe = options.probe?.attach({ queries, feeds, subscriptions, answers, generation })
  const status = yield* SubscriptionRef.make<ConnectionStatus>('reconnecting')
  const nextAttempt = yield* SubscriptionRef.make<NextAttempt | undefined>(undefined)
  // Each press of Retry now bumps it; a delay waiting on the schedule ends at the next bump.
  const retries = yield* SubscriptionRef.make(0)
  // The presses already counted when the latest attempt started: one made before its delay began waiting still ends it.
  let pressesAtAttempt = 0
  let current: Connection | undefined
  let token = options.token
  /** The latest dial reached a server that refused the token, and the renewal had no other one yet. */
  let refused = false
  let terminal: Unauthenticated | ProtocolError | Disconnected | undefined
  let nextId = 0
  let negotiated = 1
  const range = options.protocol ?? supportedProtocol
  const window = Math.max(1, options.streamWindow ?? defaultStreamWindow)
  const contractsReady = ContractCompiler.load(options.loadCode)
  const loadComparison = options.comparison ?? (() => import('./contract-compat.ts'))
  const grantEvery = Math.max(1, Math.floor(window / 2))

  /** Sends one `Invoke` on this connection and waits for its answer; interrupting it cancels the call on the server. */
  const exchange = (
    connection: Connection,
    request: { readonly operation: string; readonly input: Schema.Json; readonly correlationId?: string | undefined; readonly pin?: PinRef | undefined },
    departure: Departure,
  ): Effect.Effect<Schema.Json, WireError | Disconnected | InvalidInput> =>
    Effect.suspend(() => {
      const id = `r${++nextId}`
      const reply = Deferred.makeUnsafe<Schema.Json, WireError | Disconnected>()
      connection.pending.set(id, reply)
      return connection
        .request({ _tag: 'Invoke', id, operation: request.operation, input: request.input, correlationId: request.correlationId, pin: request.pin }, departure)
        .pipe(
          Effect.andThen(Deferred.await(reply)),
          Effect.onInterrupt(() =>
            connection.send({ _tag: 'Cancel', id }).pipe(
              // oxlint-disable-next-line effect-antislop/no-silent-error-swallow -- a dropped connection already cancelled the call
              Effect.catchTag('Disconnected', () => Effect.void),
            ),
          ),
          Effect.ensuring(Effect.sync(() => connection.pending.delete(id))),
        )
    })

  // Per operation definition, what comparing it with each server contract it differed from said: a reason, or `undefined`
  // when every call and answer still reads as it was written.
  const comparisons = new WeakMap<AnyOperation, Map<string, string | undefined>>()

  /**
   * The code that compares contracts did not load. A page still connected has lost it to a newer build, which only a reload
   * repairs; one whose server is away asks again with the call after the reconnect.
   */
  const contractsMissing = (connection: Connection, { id }: AnyOperation): ProtocolError | Disconnected =>
    current === connection
      ? new ProtocolError({ kind: 'contract', message: `${id}: the code that checks its contract did not load`, hint: 'Reload the page.' })
      : dropped(`${id} was not sent`)

  /** This client's fingerprint and the server's when they differ; `undefined` when they match or there is none to check. */
  const driftOn = (connection: Connection, operation: AnyOperation) => {
    const remote = connection.contracts?.[operation.id]
    if (remote === undefined || encodedOperations.has(operation)) return Effect.undefined
    return Effect.flatMap(
      Effect.mapError(contractsReady, () => contractsMissing(connection, operation)),
      code =>
        Effect.map(ContractFingerprint.of(operation, connection.version), local =>
          local === remote ? undefined : new code.ContractDrift({ operation: operation.id, local, remote }),
        ),
    )
  }

  /**
   * Lets a drifted call through only when the server's contract, read once from `operations.contracts`, takes what this
   * client writes and answers what it reads. A server that does not serve its contracts refuses, as does anything the
   * comparison cannot follow.
   */
  const settleDrift = (connection: Connection, operation: AnyOperation, drift: ContractDrift): Effect.Effect<void, ProtocolError | Disconnected> =>
    Effect.gen(function* () {
      const known = comparisons.get(operation) ?? new Map<string, string | undefined>()
      if (!known.has(drift.remote)) {
        const answer = yield* exchange(connection, { operation: 'operations.contracts', input: { ids: [operation.id] } }, 'now').pipe(
          Effect.catchIf(
            error => error._tag !== 'Disconnected',
            () => Effect.fail(drift.refusal()),
          ),
        )
        // An upgraded server may no longer hold this build's chunks, and that is when contracts differ: a comparison that
        // cannot load refuses the call, so the page still offers its reload.
        const { compareServed } = yield* Effect.tryPromise({
          try: loadComparison,
          catch: cause => drift.refusal(`the comparison that could prove it safe did not load (${String(cause)})`),
        })
        known.set(drift.remote, yield* compareServed({ operation, remote: drift.remote, answer }))
        comparisons.set(operation, known)
      }
      const reason = known.get(drift.remote)
      if (reason !== undefined) return yield* drift.refusal(reason)
    })

  /** Refuses a call the server would read, or answer, otherwise than this client means it, before anything is sent. */
  const checkContract = (connection: Connection, operation: AnyOperation): Effect.Effect<void, ProtocolError | Disconnected> =>
    Effect.flatMap(driftOn(connection, operation), drift => (drift === undefined ? Effect.void : settleDrift(connection, operation, drift)))

  /** The server sent this operation's fingerprint and it is this client's: a difference was refused or compared before the call ran. */
  const contractsMatch = (operation: AnyOperation) => {
    const remote = current?.contracts?.[operation.id]
    return remote !== undefined && !encodedOperations.has(operation) && comparisons.get(operation)?.has(remote) !== true
  }

  const setGeneration = (info: GenerationInfo) =>
    SubscriptionRef.update(generation, previous => (previous?.id === info.id && previous.identity === info.identity ? previous : info))

  const finish = (id: string, end: (queue: Subscription['queue']) => void) => {
    const subscription = subscriptions.get(id)
    if (!subscription || subscription.done) return
    subscription.done = true
    end(subscription.queue)
  }

  // On protocol 2 the server may send `window - queued` elements; every consumed element earns one more credit.
  const sendStream = (connection: Connection, subscription: Subscription): Effect.Effect<void, Disconnected | InvalidInput> =>
    Effect.suspend(() => {
      // The consumer may have left, or taken elements this credit already counts, while the contract was compared.
      if (subscription.done || subscriptions.get(subscription.id) !== subscription) return Effect.void
      subscription.consumed = 0
      subscription.pendingCredit = false
      return connection.request(
        {
          _tag: 'Stream',
          id: subscription.id,
          operation: subscription.operation.id,
          input: subscription.input,
          correlationId: subscription.correlationId,
          pin: subscription.pin,
          cursor: subscription.cursor,
          credit: connection.version >= flowControlVersion ? Math.max(0, window - subscription.queued) : undefined,
        },
        'feed',
      )
    })

  /**
   * Sends the subscription's request on this connection, once. `apart` is where a drifted contract is compared: the
   * reconnect passes its own scope, since the server's answer arrives only once that same fiber reads the socket.
   */
  const subscribeOn = (connection: Connection, subscription: Subscription, apart?: Scope.Scope): Effect.Effect<void, Disconnected> =>
    Effect.suspend(() => {
      if (subscription.done || subscription.lagged || subscription.sentOn === connection) return Effect.void
      subscription.sentOn = connection
      const refuse = (refused: ProtocolError | InvalidInput) =>
        Effect.sync(() => finish(subscription.id, queue => Queue.failCauseUnsafe(queue, Cause.fail(refused))))
      const settled = (drift: ContractDrift) =>
        settleDrift(connection, subscription.operation, drift).pipe(
          Effect.andThen(sendStream(connection, subscription)),
          Effect.catchTags({ ProtocolError: refuse, InvalidInput: refuse }),
          quietly,
        )
      return Effect.flatMap(driftOn(connection, subscription.operation), drift => {
        if (drift === undefined) return Effect.catchTag(sendStream(connection, subscription), 'InvalidInput', refuse)
        return apart === undefined ? settled(drift) : Effect.asVoid(Effect.forkIn(settled(drift), apart))
      }).pipe(
        Effect.catchTag('ProtocolError', refuse),
        // The connection went while the comparing code loaded: the reconnect sends this subscription, so its stream lives on.
        Effect.catchIf(
          () => apart === undefined && current !== connection,
          () => Effect.void,
        ),
      )
    })

  // oxlint-disable-next-line effect-antislop/no-silent-error-swallow -- a dropped connection already ended the request; the reconnect resubscribes
  const quietly = (effect: Effect.Effect<void, Disconnected>) => Effect.catchTag(effect, 'Disconnected', () => Effect.void)

  /** Stops delivery of a stream that fell behind; the consumer resumes it from `cursor` when it reaches the marker. */
  const lag = (subscription: Subscription, cursor: string) => {
    subscription.lagged = true
    subscription.sentOn = undefined
    subscription.followingOn = undefined
    subscription.cursor = cursor
    Queue.offerUnsafe(subscription.queue, { _tag: 'Lagged', cursor })
  }

  /** More elements than the window: a version-1 server, or one that ignored its credit. Never hold them. */
  const overrun = (connection: Connection, subscription: Subscription): Effect.Effect<void> => {
    const cursor = subscription.cursor
    if (cursor === undefined) {
      finish(subscription.id, queue =>
        Queue.failCauseUnsafe(
          queue,
          Cause.fail(
            new ProtocolError({
              kind: 'overflow',
              message: `${subscription.operation.id}: the server sent more than ${window} unconsumed elements and the stream has no resume cursor`,
              hint: 'Upgrade the server to transport protocol 2 (flow control), consume the stream faster, or raise streamWindow.',
            }),
          ),
        ),
      )
    } else lag(subscription, cursor)
    return quietly(connection.send({ _tag: 'Cancel', id: subscription.id }))
  }

  /** The previous element was fully processed: count it and return credit once a batch is ready. */
  const creditPrevious = (subscription: Subscription): Effect.Effect<void> =>
    Effect.suspend(() => {
      const connection = subscription.sentOn
      if (connection === undefined || connection !== current || connection.version < flowControlVersion) return Effect.void
      subscription.consumed += 1
      if (subscription.consumed < grantEvery) return Effect.void
      const n = subscription.consumed
      subscription.consumed = 0
      return quietly(connection.send({ _tag: 'Credit', id: subscription.id, n }))
    })

  const route = (connection: Connection, frame: ServerFrame): Effect.Effect<void> => {
    return Match.valueTags(frame, {
      Generation: frame => {
        if (frame.contracts !== undefined) connection.contracts = frame.contracts
        return setGeneration(frame.generation)
      },
      ProtocolError: frame => Effect.logWarning('the server could not decode a frame', frame.message),
      // Any frame proves the server alive (`heartbeat`): the read loop noted it already.
      Pong: () => Effect.void,
      Taken: frame => Effect.sync(() => connection.taken(frame.id)),
      Following: frame =>
        Effect.suspend(() => {
          const subscription = subscriptions.get(frame.id)
          if (!subscription || subscription.done || subscription.lagged) return Effect.void
          const input = sharingKey(subscription.operation.id, subscription.input)
          // Two requests of one page for the same changes: what the first already heard needs no second word.
          const heard = Array.from(subscriptions.values()).some(
            other => !other.done && other.followingOn === connection && sharingKey(other.operation.id, other.input) === input,
          )
          subscription.followingOn = connection
          return heard ? Effect.void : PubSub.publish(followed, { operation: subscription.operation.id, input: subscription.input })
        }),
      Welcome: unexpectedHandshake,
      Rejected: unexpectedHandshake,
      Incompatible: unexpectedHandshake,
      Result: frame => {
        return Effect.sync(() => {
          const reply = connection.pending.get(frame.id)
          if (!reply) return
          // SAFETY: the server encodes every unary result with the operation's JSON codec before it sends the frame.
          Deferred.doneUnsafe(reply, Effect.succeed(frame.output as Schema.Json))
        })
      },
      Element: frame => {
        return Effect.suspend(() => {
          const subscription = subscriptions.get(frame.id)
          if (!subscription || subscription.done || subscription.lagged) return Effect.void
          if (subscription.queued >= window) return overrun(connection, subscription)
          if (frame.cursor !== undefined) subscription.cursor = frame.cursor
          subscription.queued += 1
          Queue.offerUnsafe(subscription.queue, { _tag: 'Element', output: frame.output })
          return Effect.void
        })
      },
      Lagged: frame => {
        return Effect.sync(() => {
          const subscription = subscriptions.get(frame.id)
          if (subscription && !subscription.done && !subscription.lagged) lag(subscription, frame.cursor)
        })
      },
      Complete: frame => Effect.sync(() => finish(frame.id, Queue.endUnsafe)),
      Failure: frame => {
        return Effect.sync(() => {
          const reply = connection.pending.get(frame.id)
          if (reply) Deferred.doneUnsafe(reply, Effect.fail(frame.error))
          finish(frame.id, queue => Queue.failCauseUnsafe(queue, Cause.fail(frame.error)))
        })
      },
    })
  }

  const acquireWebSocket = Effect.flatMap(Effect.service(Socket.WebSocketConstructor), makeWebSocket =>
    Effect.acquireRelease(
      Effect.try({ try: () => makeWebSocket(url), catch: cause => new Socket.SocketError({ reason: new Socket.SocketOpenError({ kind: 'Unknown', cause }) }) }),
      webSocket => Effect.sync(() => webSocket.close(1000)),
    ),
  )

  /** One connection from dial to drop. Fails before `Welcome`; succeeds when a welcomed connection ends, so backoff restarts. */
  const session = Effect.gen(function* () {
    pressesAtAttempt = yield* SubscriptionRef.get(retries)
    refused = false
    if (options.provenToken !== undefined && (yield* Deferred.isDone(welcomed))) {
      const proven = yield* options.provenToken
      if (Option.isNone(proven)) return yield* dropped(`what listens at ${url} did not prove that it is the server this client was connected to`)
      token = proven.value
    }
    // One socket per session: a write still pending on a dropped connection fails instead of leaking into the next one.
    const socket = yield* Socket.fromWebSocket(acquireWebSocket, { disableReconnects: true, openTimeout: options.openTimeout })
    const pull = yield* Socket.readerString(socket).pipe(Effect.mapError(error => dropped(`could not reach ${url}: ${error.message}`)))
    const writer = yield* socket.writer
    const write = (text: string) => writer.write(text).pipe(Effect.mapError(error => dropped(error.message)))
    // Once `Welcome` says the server takes joined calls; a call still in the line has nothing to cancel on the server.
    let line: ReadLine | undefined
    const send = (frame: ClientFrame) => (frame._tag === 'Cancel' && line?.withdraw(frame.id) === true ? Effect.void : write(encodeClientFrame(frame)))
    const pending: Connection['pending'] = new Map()
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* ready.close
        current = undefined
        const lost = dropped('the connection dropped while the call was in flight; retry if the operation is safe to repeat')
        for (const reply of pending.values()) Deferred.doneUnsafe(reply, Effect.fail(lost))
        yield* SubscriptionRef.set(status, 'reconnecting')
      }),
    )
    yield* send({ _tag: 'Hello', token, protocol: range, client: options.client })
    const readRaw = pull.pipe(
      Effect.map(messages => messages.flatMap(framesOf)),
      Effect.mapError(error => dropped(error.message)),
    )
    const [firstRaw, ...rest] = yield* readRaw
    const first = yield* decodeServerFrame(firstRaw).pipe(Effect.mapError(invalidValue('handshake')))
    if (first._tag === 'Rejected') {
      const renewed = options.renewToken !== undefined && (yield* Deferred.isDone(welcomed)) ? yield* options.renewToken : Option.none<string>()
      if (Option.isNone(renewed)) return yield* new Unauthenticated({ reason: first.reason })
      // The same token again is no answer yet: a server that hands its port over still answers for a moment on the
      // connections it had accepted (`handoverGrace`), and it hands out the token its successor refuses.
      refused = renewed.value === token
      token = renewed.value
      // The reconnect loop dials again with the renewed token; its log says why the old one went.
      return yield* dropped(first.reason)
    }
    if (first._tag === 'Incompatible')
      return yield* versionMismatch(
        `no transport protocol version in common: the server speaks ${first.supported.min}–${first.supported.max}, this client ${range.min}–${range.max}`,
        first.hint,
      )
    if (first._tag !== 'Welcome') return yield* new ProtocolError({ message: `expected Welcome, got ${first._tag}` })
    // A server from before negotiation sends no version: it speaks 1.
    const version = first.protocol ?? 1
    if (version < range.min || version > range.max)
      return yield* versionMismatch(
        `the server chose transport protocol ${version}, outside this client's ${range.min}–${range.max}`,
        version < range.min
          ? 'Upgrade the server (notre upgrade on that installation) to a version that speaks this protocol.'
          : 'Upgrade the client (notre upgrade, or @notrecode/sdk to the server version).',
      )
    negotiated = version
    const limits = first.limits
    if (options.joinReads !== undefined && version >= joinedCallsVersion)
      line = yield* options.joinReads.line({
        write,
        maxChars: limits === undefined ? Number.POSITIVE_INFINITY : limits.maxFrameBytes / 3,
        grace: options.joinReads.grace ?? '2 seconds',
      })
    const request = (frame: RequestFrame, departure: Departure): Effect.Effect<void, Disconnected | InvalidInput> => {
      observe?.(frame)
      const text = encodeClientFrame(frame)
      const depart = line === undefined ? write(text) : line.depart({ id: frame.id, text, departure })
      if (limits === undefined || text.length <= limits.maxFrameBytes / 3 - joinedEnvelope) return depart
      const bytes = utf8.encode(text).byteLength + (line === undefined ? 0 : joinedEnvelope)
      return bytes <= limits.maxFrameBytes ? depart : Effect.fail(frameTooLarge({ operation: frame.operation, bytes, limit: limits.maxFrameBytes }))
    }
    const connection: Connection = { send, request, taken: id => line?.taken(id), pending, version, contracts: first.contracts }
    yield* setGeneration(first.generation)
    const own = yield* Effect.scope
    yield* Effect.forEach(Array.from(subscriptions.values()), subscription => subscribeOn(connection, subscription, own), { discard: true })
    current = connection
    yield* ready.open
    yield* SubscriptionRef.set(nextAttempt, undefined)
    yield* SubscriptionRef.set(status, 'connected')
    yield* Deferred.succeed(welcomed, { participant: first.participant })
    const routeAll = (raws: ReadonlyArray<string>) =>
      Effect.forEach(
        raws,
        raw =>
          decodeServerFrame(raw).pipe(
            Effect.matchEffect({
              onSuccess: frame => {
                observe?.(frame, raw.length)
                return route(connection, frame)
              },
              onFailure: error => Effect.logWarning('dropped an undecodable server frame', error.message),
            }),
          ),
        { discard: true },
      )
    yield* routeAll(rest)
    let heardAt = yield* Clock.currentTimeMillis
    const heard = Effect.map(Clock.currentTimeMillis, now => {
      heardAt = now
    })
    const reading = readRaw.pipe(
      Effect.tap(() => heard),
      Effect.flatMap(routeAll),
      Effect.forever,
    )
    // A drop after Welcome ends the session normally; the loop reconnects.
    yield* (
      options.heartbeat === undefined
        ? reading
        : Effect.raceFirst(
            reading,
            watchdog(options.heartbeat, send, () => heardAt),
          )
    ).pipe(Effect.catchTag('Disconnected', error => Effect.logDebug('connection dropped; reconnecting', error.message)))
  }).pipe(Effect.scoped)

  // The schedule's delay is waited out here, where Retry now can end it, and published for a countdown; the schedule
  // itself then sleeps zero.
  const reconnect = (options.reconnect ?? Reconnect.pauses).pipe(
    Schedule.modifyDelay(({ attempt, duration }) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        yield* SubscriptionRef.set(nextAttempt, { attempt, at: now + Duration.toMillis(duration), refused })
        const pressed = SubscriptionRef.changes(retries).pipe(
          Stream.filter(presses => presses > pressesAtAttempt),
          Stream.runHead,
        )
        yield* Effect.raceFirst(Effect.sleep(duration), pressed)
        yield* SubscriptionRef.set(nextAttempt, undefined)

        return Duration.zero
      }),
    ),
  )
  const end = (error: Disconnected | Unauthenticated | ProtocolError) =>
    Effect.gen(function* () {
      terminal = error
      // Every subscription still open ends on the same terminal reason, as a call does: a refused handshake or a version
      // the server cannot speak is not a dropped connection, and its hint is the one the caller needs.
      for (const subscription of subscriptions.values()) {
        if (subscription.done) continue
        subscription.done = true
        Queue.failCauseUnsafe(subscription.queue, Cause.fail(error))
      }
      yield* Deferred.fail(welcomed, error)
      yield* SubscriptionRef.set(nextAttempt, undefined)
      yield* SubscriptionRef.set(status, 'closed')
      yield* ready.open
    })
  // The first attempt fails `connect` at once; later drops retry with backoff until the scope closes or the token is refused.
  yield* session.pipe(
    Effect.andThen(Effect.forever(Effect.retry(session, { schedule: reconnect, while: error => error._tag === 'Disconnected' }))),
    Effect.catch(end),
    Effect.forkScoped,
  )
  const welcome = yield* Deferred.await(welcomed)

  const awaitConnection: Effect.Effect<Connection, Disconnected | Unauthenticated | ProtocolError> = ready.whenOpen(
    Effect.suspend(() => {
      if (current) return Effect.succeed(current)
      if (terminal) return Effect.fail(terminal)
      return awaitConnection
    }),
  )

  const scope = yield* Effect.scope

  const leavesAtOnce = (operation: string) => (options.joinReads?.exceptReads ?? []).some(pattern => matches(operation, pattern))
  const departureOf = (request: { readonly operation: string; readonly readOnly: boolean }): Departure => {
    if (!request.readOnly) return 'change'
    return leavesAtOnce(request.operation) ? 'now' : 'read'
  }

  /**
   * One call on the live connection. A `repeatable` one the drop cut waits for the next connection and is sent again, so
   * a page's reads ride out a reconnect instead of failing; once the client has ended, the drop is the answer.
   */
  const call = (request: {
    readonly operation: string
    readonly input: Schema.Json
    readonly options: RequestOptions | undefined
    readonly repeatable: boolean
    readonly readOnly: boolean
    readonly check: (connection: Connection) => Effect.Effect<void, ProtocolError | Disconnected>
  }): Effect.Effect<Schema.Json, WireError | ClientError> =>
    Effect.gen(function* () {
      const connection = yield* awaitConnection
      yield* request.check(connection)

      return yield* exchange(
        connection,
        {
          operation: request.operation,
          input: request.input,
          correlationId: request.options?.correlationId,
          pin: request.options?.pin,
        },
        departureOf(request),
      )
    }).pipe(Effect.catchTag('Disconnected', error => (request.repeatable && terminal === undefined ? call(request) : Effect.fail(error))))

  // The reads a view asked to `keep`: reused until an `invalidate` or a recognition names them.
  const keptFresh = new Set<string>()
  // Bumped by every write, so a guess waits for an answer to a read sent after its write settled.
  let writes = 0
  // A write's guesses per read, oldest first, drawn over that read's last answer until the write fails or, once it
  // succeeded (`settledAt`), until a read sent after that answers.
  const overlays = new Map<string, Array<Overlay>>()
  const changed = yield* PubSub.unbounded<string>()
  const shown = (key: string) => (overlays.get(key) ?? []).reduce<Schema.Json | undefined>((answer, patch) => patch.update(answer), answers.get(key)?.value)
  const keepOverlays = (key: string, keep: (patch: Overlay) => boolean) => {
    const kept = (overlays.get(key) ?? []).filter(keep)
    if (kept.length === 0) overlays.delete(key)
    else overlays.set(key, kept)
    PubSub.publishUnsafe(changed, key)
  }
  const remember = (options: {
    readonly key: string
    readonly input: Schema.Json
    readonly value: Schema.Json
    readonly at: number
    readonly generation: GenerationInfo | undefined
    /** `writes` when the read was sent. */
    readonly sent: number
  }) => {
    // Asked before a write and answered after a read asked since: what is held is newer.
    if ((answers.get(options.key)?.sent ?? 0) > options.sent) return
    answers.delete(options.key)
    answers.set(options.key, { input: options.input, value: options.value, at: options.at, generation: options.generation, sent: options.sent })
    // The least recently answered goes first: past the cap, the oldest is the first key (never undefined, the map is full).
    if (answers.size > rememberedAnswers) answers.delete(answers.keys().next().value ?? '')
    // A read sent before the write settled may not hold what it wrote: the guess waits for one sent after it.
    keepOverlays(options.key, patch => patch.settledAt > options.sent)
  }

  const catalogs = options.catalogs ?? []
  const isCatalog = (operation: string) => catalogs.some(pattern => matches(operation, pattern))

  // A read sent after a write must see it, so a write ends the joins it may change: those its `invalidates` names, or all.
  // A kept answer (`keep`) and a catalog's survive a write that names nothing, because the client cannot know what that
  // write changed: only an `invalidate` naming its operation, or a declaration naming it, drops them.
  const invalidate = (patterns: ReadonlyArray<string> | undefined) => {
    writes += 1
    for (const key of queries.keys()) if (named(patterns, key)) queries.delete(key)
    staleAnswers(patterns)
  }
  const named = (patterns: ReadonlyArray<string> | undefined, key: string) => {
    const operation = key.slice(0, key.indexOf('\n'))
    return patterns === undefined ? !isCatalog(operation) : patterns.some(pattern => matches(operation, pattern))
  }
  /** The reads under way, by sharing key: one a write or an `invalidate` may change meanwhile answers its callers and is kept as stale. */
  const asking = new Map<string, Asked>()
  const staleAnswers = (patterns: ReadonlyArray<string> | undefined, where?: InvalidateWhere) => {
    for (const [key, answer] of answers)
      if (named(patterns, key) && (patterns !== undefined || !keptFresh.has(key)) && holds(answer.input, where)) answer.at = Number.NEGATIVE_INFINITY
    // Asked before this and answered after it: the server may have read it before the change.
    for (const [key, asked] of asking) if (named(patterns, key) && holds(asked.input, where)) asked.outdated = true
  }

  // The reads and watches this server said it does not have, each with the generation that said so: only a new one can
  // add them, so the next view that asks (a page asks each thread for its rights) is refused here.
  const absent = new Map<string, { readonly error: ResolutionError; readonly generation: GenerationInfo }>()
  const refusedIn = (generationIn: GenerationInfo | undefined, operation: string) => {
    const refused = absent.get(operation)
    return refused !== undefined && refused.generation === generationIn ? refused.error : undefined
  }
  const rememberAbsent = (generationIn: GenerationInfo | undefined, operation: string) => (error: ResolutionError) =>
    Effect.sync(() => {
      if (error.kind === 'UnknownOperation' && error.operationId === operation && generationIn !== undefined)
        absent.set(operation, { error, generation: generationIn })
    })

  // A read shared with every identical one in flight, or answered from `answers` while younger than `maxAge` (a
  // catalog: while read in the current generation), or, with `keep`, until an `invalidate` names its operation.
  const read = (options: {
    readonly operation: string
    readonly input: Schema.Json
    readonly run: Effect.Effect<unknown, SharedError>
    readonly asked: RequestOptions | undefined
  }) =>
    Effect.gen(function* () {
      const key = sharingKey(options.operation, options.input)
      const letGo = options.asked?.letGo === true || (yield* ReadsLetGo)
      // `setGeneration` keeps the same object while the generation holds, so identity says whether it changed.
      const generationIn = yield* SubscriptionRef.get(generation)
      const refused = refusedIn(generationIn, options.operation)
      if (refused !== undefined) return yield* refused
      const catalogIn = isCatalog(options.operation) ? generationIn : undefined
      const answered = answers.get(key)
      // Fresh: a read asked to keep (until an `invalidate` or a recognition names it), a catalog's in this generation, or
      // younger than `maxAge`. A stale answer's `at` is -Infinity, so it is never fresh.
      const sameGeneration = catalogIn !== undefined && answered?.generation === catalogIn
      const maxAge = keptFresh.has(key) || sameGeneration ? Number.POSITIVE_INFINITY : (options.asked?.maxAge ?? 0)
      if (answered !== undefined && (yield* Clock.currentTimeMillis) - answered.at < maxAge) return answered.value
      // Kept as it arrives, before the request closes: a view that asks just then, or after the asker has left, takes it.
      const ask = Effect.gen(function* () {
        // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: a write during the read bumps it.
        const sent = writes
        const asked: Asked = { input: options.input, outdated: false }
        asking.set(key, asked)
        const output = yield* options.run.pipe(
          Effect.tapErrorTag('ResolutionError', rememberAbsent(generationIn, options.operation)),
          Effect.ensuring(Effect.sync(() => asking.get(key) === asked && asking.delete(key))),
        )
        // SAFETY: a frame's output is the server's own JSON encoding of the result (`frame.output` above), decoded after this.
        const value = output as Schema.Json
        // A read that lost a write cannot come back fresh.
        const answeredAt = asked.outdated ? Number.NEGATIVE_INFINITY : yield* Clock.currentTimeMillis
        if (options.asked?.keep) keptFresh.add(key)
        remember({ key, input: options.input, value, at: answeredAt, generation: catalogIn, sent })

        return value
      })
      const received = Option.getOrNull(
        yield* Stream.runHead(
          join({
            requests: queries,
            key,
            source: Stream.fromEffect(ask),
            replay: true,
            rendezvous: false,
            linger: letGo ? undefined : abandonedReadGrace,
          }),
        ),
      )
      // The newest answer of this read stays in memory (a later `keep` draws it at once, `remembered` reads it); only a read
      // that asked to keep is reused without asking the server again.
      if (options.asked?.keep) keptFresh.add(key)

      // SAFETY: `ask` is the one source of a read's shared request, so what it hands over is the answer it kept.
      return received as Schema.Json
    })

  const pump = (requests: Map<string, Shared>, key: string, shared: Shared, source: Stream.Stream<unknown, SharedError>) =>
    source.pipe(
      Stream.runForEach(element =>
        Effect.suspend(() => {
          if (shared.latest) shared.history = [element]
          else if (shared.history !== undefined && shared.history.push(element) > shared.replayable) {
            shared.history = undefined
          }
          if (shared.parked !== undefined && shared.parked.push(element) > lingerBacklog) {
            shared.parked.length = 0
            if (requests.get(key) === shared) requests.delete(key)
          }
          return Effect.forEach(Array.from(shared.listeners), listener => Queue.offer(listener, element), { discard: true })
        }),
      ),
      Effect.onExit(exit =>
        Effect.sync(() => {
          if (requests.get(key) === shared) requests.delete(key)
          for (const listener of shared.listeners) {
            if (exit._tag === 'Success') Queue.endUnsafe(listener)
            else Queue.failCauseUnsafe(listener, exit.cause)
          }
        }),
      ),
    )

  const join = (options: {
    readonly requests: Map<string, Shared>
    readonly key: string
    readonly source: Stream.Stream<unknown, SharedError>
    readonly replay: boolean | 'latest'
    /**
     * A feed hands an element over only when its consumer asks for it, so a stalled reader keeps its credit; a query's
     * answer is buffered for its `runHead`, whose subscription may end before the pump offers it.
     */
    readonly rendezvous: boolean
    readonly linger?: Duration.Input | undefined
    readonly follow?: StreamOptions['follow']
    /** Takes a request that already sent elements, and none of them: the reader wants only what comes next. */
    readonly late?: boolean
  }): Stream.Stream<unknown, SharedError> =>
    Stream.unwrap(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const requests = options.requests
          const key = options.key
          const listener = yield* Queue.bounded<unknown, SharedError | Cause.Done>(options.rendezvous ? 0 : window)
          const { follow, late = false } = options
          const inFlight = requests.get(key)
          // A request that sent more than it keeps stays listed for late readers; any other reader opens its own.
          const takes = (request: Shared) =>
            follow === undefined ? late || request.history !== undefined || request.linger !== undefined : serves(request, follow)
          const existing = inFlight !== undefined && takes(inFlight) ? inFlight : undefined
          const shared: Shared = existing ?? {
            history: [],
            followed: follow === undefined ? undefined : { after: follow.after },
            replayable: options.replay === false && follow?.after === undefined ? 0 : shareHistory,
            latest: options.replay === 'latest',
            listeners: new Set(),
            fiber: undefined,
            linger: options.linger,
            parked: undefined,
          }
          // A snapshot feed's last element already says everything parked meanwhile.
          const sent = late || (follow !== undefined && shared.followed?.after !== follow.after) ? [] : (shared.history ?? [])
          const missed = shared.latest ? Array.from(sent) : [...sent, ...(shared.parked ?? [])]
          shared.parked = undefined
          shared.listeners.add(listener)
          const stop = Effect.suspend(() => {
            if (requests.get(key) === shared) requests.delete(key)
            return shared.fiber === undefined ? Effect.void : Fiber.interrupt(shared.fiber)
          })
          yield* Effect.addFinalizer(() =>
            Effect.suspend(() => {
              shared.listeners.delete(listener)
              Queue.shutdownUnsafe(listener)
              if (shared.listeners.size > 0 || shared.fiber === undefined) return Effect.void
              // A read a write unlisted lingers too: nobody joins it any more, but its answer is what the next view draws
              // while it reads again.
              if (shared.linger === undefined || shared.fiber.pollUnsafe() !== undefined) return stop
              const parked: Array<unknown> = []
              shared.parked = parked
              return Effect.sleep(shared.linger).pipe(
                Effect.andThen(Effect.suspend(() => (shared.parked === parked ? stop : Effect.void))),
                Effect.forkIn(scope),
                Effect.asVoid,
              )
            }),
          )
          if (existing === undefined) {
            requests.set(key, shared)
            shared.fiber = yield* Effect.forkIn(pump(requests, key, shared, options.source), scope)
          }

          return Stream.concat(Stream.fromIterable(missed), Stream.fromQueue(listener))
        }),
      ),
    )

  const invoke: TransportClient['invoke'] = (operation, input, requestOptions) =>
    Effect.gen(function* () {
      const encoded = yield* Schema.encodeUnknownEffect(Codecs.json(operation.input))(input).pipe(Effect.mapError(invalidInput(operation.id)))
      const run = call({
        operation: operation.id,
        input: encoded,
        options: requestOptions,
        // A write carrying an idempotency key is safe to send again: the kernel answers the repeat with the first result.
        readOnly: operation.kind === 'query',
        repeatable: operation.kind === 'query' || operation.idempotent === true || operation.idempotencyKey?.(input, {}) !== undefined,
        check: connection => checkContract(connection, operation),
      })
      if (operation.kind !== 'query') invalidate(operation.invalidates)
      const output =
        operation.kind === 'query' && requestOptions?.correlationId === undefined && requestOptions?.pin === undefined
          ? yield* read({
              operation: operation.id,
              input: encoded,
              run,
              asked: requestOptions,
            })
          : yield* run
      return yield* Schema.decodeUnknownEffect(Codecs.json(operation.output))(output).pipe(Effect.mapError(invalidValue(operation.id)))
    }).pipe(Effect.catchTag('OperationFailed', failure => operationError(operation, failure, contractsMatch(operation))))

  // Without a contract the kind is unknown: treated as a write and never shared, unless the caller vouches it is a read.
  const invokeById: TransportClient['invokeById'] = (operation, input, requestOptions) =>
    Effect.suspend(() => {
      const readOnly = requestOptions?.readOnly === true || isCatalog(operation)
      const run = call({
        operation,
        input,
        options: requestOptions,
        repeatable: readOnly,
        readOnly,
        check: () => Effect.void,
      })
      if (!readOnly) invalidate(requestOptions?.invalidates)
      if (!readOnly || requestOptions?.correlationId !== undefined || requestOptions?.pin !== undefined) return run
      return read({ operation, input, run, asked: requestOptions })
    })

  const remembered: NonNullable<TransportClient['remembered']> = (operation, input) => answers.get(sharingKey(operation, input))?.value

  // A view that knows a thread's page changed says so itself: the client cannot see a thread's messages, only the
  // operations a write names.
  const invalidateReads: NonNullable<TransportClient['invalidate']> = options => Effect.sync(() => staleAnswers(options.operations, options.where))

  const watch: NonNullable<TransportClient['watch']> = (operation, input) => {
    const key = sharingKey(operation, input)
    return Stream.unwrap(
      Effect.map(PubSub.subscribe(changed), changes =>
        Stream.concat(Stream.make(key), Stream.fromSubscription(changes)).pipe(
          Stream.filter(changedKey => changedKey === key),
          Stream.map(() => shown(key)),
        ),
      ),
    )
  }

  const optimistic: NonNullable<TransportClient['optimistic']> = options =>
    Effect.suspend(() => {
      const placed = options.patches.map(patch => {
        const key = sharingKey(patch.operation, patch.input)
        const pending: Overlay = { update: patch.update, settledAt: Number.POSITIVE_INFINITY }
        overlays.set(key, [...(overlays.get(key) ?? []), pending])
        PubSub.publishUnsafe(changed, key)
        return { key, pending }
      })
      return options.write.pipe(
        Effect.onExit(exit =>
          Effect.sync(() => {
            const succeeded = exit._tag === 'Success'
            // The next read of each is its own and asks the server: one in flight was sent before the write settled.
            if (succeeded) invalidate(options.patches.map(patch => patch.operation))
            for (const { key, pending } of placed) {
              if (succeeded) pending.settledAt = writes
              else keepOverlays(key, patch => patch !== pending)
            }
          }),
        ),
      )
    })

  /** One `Stream` request, resubscribed across reconnects and lags; elements are the server's encoded output. */
  const subscribe = (
    operation: AnyOperation,
    encoded: Schema.Json,
    requestOptions: StreamOptions | undefined,
  ): Stream.Stream<unknown, WireError | Unauthenticated | Disconnected | ProtocolError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Never full: the server sends at most the credit (`window - queued`), an overrun is cancelled, and one slot holds the lag marker.
        const queue = yield* Queue.bounded<Delivery, WireError | Unauthenticated | Disconnected | ProtocolError | Cause.Done>(window + 1)
        const subscription: Subscription = {
          id: `s${++nextId}`,
          operation,
          input: encoded,
          correlationId: requestOptions?.correlationId,
          pin: requestOptions?.pin,
          queue,
          cursor: undefined,
          sentOn: undefined,
          done: false,
          queued: 0,
          consumed: 0,
          pendingCredit: false,
          lagged: false,
          followingOn: undefined,
        }
        subscriptions.set(subscription.id, subscription)
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            subscriptions.delete(subscription.id)
            if (subscription.done || !current || subscription.sentOn !== current) return Effect.void
            return quietly(current.send({ _tag: 'Cancel', id: subscription.id }))
          }),
        )
        yield* Effect.flatMap(awaitConnection, connection => subscribeOn(connection, subscription))

        const resume = (lagged: StreamLag) =>
          Effect.andThen(
            requestOptions?.onLagged?.(lagged) ?? Effect.void,
            Effect.suspend(() => {
              subscriptions.delete(subscription.id)
              subscription.id = `s${++nextId}`
              subscriptions.set(subscription.id, subscription)
              subscription.lagged = false
              return current === undefined ? Effect.void : quietly(subscribeOn(current, subscription))
            }),
          )
        const deliver = (delivery: Delivery): Effect.Effect<ReadonlyArray<unknown>> =>
          delivery._tag === 'Lagged'
            ? Effect.as(resume({ cursor: delivery.cursor }), [])
            : Effect.suspend(() => {
                subscription.queued -= 1
                const pay = subscription.pendingCredit ? creditPrevious(subscription) : Effect.void
                subscription.pendingCredit = true
                return Effect.as(pay, [delivery.output])
              })
        return Stream.fromQueue(queue).pipe(Stream.mapEffect(deliver), Stream.flattenIterable)
      }),
    )

  const stream: TransportClient['stream'] = (operation, input, requestOptions) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const encoded = yield* Schema.encodeUnknownEffect(Codecs.json(operation.input))(input).pipe(Effect.mapError(invalidInput(operation.id)))
        const follow = operation.resume === undefined ? undefined : requestOptions?.follow
        const after = follow?.after
        const begun =
          operation.resume === undefined || after === undefined
            ? encoded
            : yield* Schema.encodeUnknownEffect(Codecs.json(operation.input))(operation.resume.from(input, after)).pipe(
                Effect.mapError(invalidInput(operation.id)),
              )

        const generationIn = yield* SubscriptionRef.get(generation)
        const refused = refusedIn(generationIn, operation.id)
        if (refused !== undefined) return Stream.fail(refused)
        const absence = rememberAbsent(generationIn, operation.id)
        const source = subscribe(operation, begun, requestOptions).pipe(
          Stream.tapError(error => (error._tag === 'ResolutionError' ? absence(error) : Effect.void)),
        )
        const shareable =
          operation.kind === 'subscription' &&
          requestOptions?.correlationId === undefined &&
          requestOptions?.pin === undefined &&
          requestOptions?.onLagged === undefined
        const decodeOutput = Schema.decodeUnknownEffect(Codecs.json(operation.output))
        const replay = requestOptions?.replay ?? false
        // A replaying stream and one that does not never share, nor one that replays the last element only: the key says which.
        const kept = replay === 'latest' ? 'latest' : replay ? 'replay' : 'live'
        const key = `${follow === undefined ? kept : 'follow'}\n${sharingKey(operation.id, encoded)}`
        const linger = requestOptions?.linger
        const late = follow === undefined && requestOptions?.follow?.late === true
        const shared = join({ requests: feeds, key, source, replay, rendezvous: true, follow, late })

        // A lingering view reads the shared request through its own lingering one, which parks what the view misses.
        return (
          !shareable
            ? source
            : linger === undefined
              ? shared
              : join({ requests: feeds, key: `${linger.key}\n${key}`, source: shared, replay, rendezvous: true, linger: linger.duration })
        ).pipe(Stream.mapEffect(output => decodeOutput(output).pipe(Effect.mapError(invalidValue(operation.id)))))
      }),
    ).pipe(Stream.catchTag('OperationFailed', failure => Stream.fromEffect(operationError(operation, failure, contractsMatch(operation)))))

  return {
    participant: welcome.participant,
    invoke,
    invokeById,
    remembered,
    invalidate: invalidateReads,
    watch,
    optimistic,
    stream,
    generations: SubscriptionRef.changes(generation).pipe(Stream.filter(Predicate.isNotUndefined)),
    following: Stream.fromPubSub(followed),
    status: SubscriptionRef.changes(status),
    nextAttempt: SubscriptionRef.changes(nextAttempt),
    retryNow: SubscriptionRef.update(retries, count => count + 1),
    protocol: Effect.sync(() => negotiated),
    backlog: Effect.sync(() => {
      let queued = 0
      for (const subscription of subscriptions.values()) queued += subscription.queued
      return { streams: subscriptions.size, queued }
    }),
  }
})
