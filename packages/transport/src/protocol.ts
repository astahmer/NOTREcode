import { WireError } from '@notrecode/kernel/errors'
import { type Participant as ParticipantType } from '@notrecode/kernel/invocation'
import { type GenerationInfo as GenerationInfoType, type PinRef as PinRefType } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema } from 'effect'
import { SecureRandom } from 'effect/crypto'

/**
 * Wire protocol: one JSON frame per WebSocket message. `input` and `output` carry values encoded with the operation's
 * own Schemas, so the transport stays generic over every registered operation; failures are the kernel's `WireError`.
 *
 * A connection starts with the client's `Hello`; the server answers `Welcome` or `Rejected` and dispatches nothing
 * before a successful `Hello`. Request ids are chosen by the client and scoped to one connection.
 */

const participantKinds = ['human', 'agent', 'bot', 'service', 'webhook', 'mcp', 'automation', 'worker'] as const

export const Participant: Schema.Codec<ParticipantType> = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(participantKinds),
  installation: Schema.optionalKey(Schema.String),
  onBehalfOf: Schema.optionalKey(Schema.suspend((): Schema.Codec<ParticipantType> => Participant)),
})

const clientKinds = ['cli', 'web', 'tui', 'mcp', 'worker', 'sdk', 'other'] as const

/**
 * What a client says it is, in `Hello` and in the `x-notrecode-client` header. Self-reported and untrusted: it labels a
 * session for its owner, it never grants anything. Every field is bounded because it crosses the wire.
 */
export const ClientInfo = Schema.Struct({
  kind: Schema.Literals(clientKinds),
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  version: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
  host: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(255))),
  user: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  platform: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
})
export type ClientInfo = typeof ClientInfo.Type

const PluginList = Schema.Array(Schema.Struct({ id: Schema.String, version: Schema.String }))
const Ids = Schema.Array(Schema.String)

export const GenerationInfo: Schema.Codec<GenerationInfoType> = Schema.Struct({
  id: Schema.Number,
  identity: Schema.String,
  plugins: PluginList,
  changes: Schema.Struct({ added: Ids, removed: Ids, changed: Ids }),
  diagnostics: Ids,
})

/**
 * The behavior a call runs on (`InvokeOptions.pin`): the content identity of the generation it started on, and the
 * plugins that generation names. A durable run sends the pin it stored, so a call resuming after a plugin swap runs the
 * behavior it started on; a pin the server no longer holds fails as it does locally (`PlanDrift`).
 */
export const PinRef: Schema.Codec<PinRefType> = Schema.Struct({ identity: Schema.String, plugins: Schema.Array(Schema.String) })

const request = {
  id: Schema.String,
  operation: Schema.String,
  input: Schema.Unknown,
  correlationId: Schema.optional(Schema.String),
  pin: Schema.optional(PinRef),
}

/**
 * Protocol versions. 1: the original frames. 2: credit-based stream flow control (`Stream.credit`, `Credit`, `Lagged`)
 * and operation contract fingerprints in `Welcome` / `Generation`. A peer that sends no range speaks 1 only.
 *
 * A range is ordered (`min <= max`): an inverted one names no version at all, so it is a malformed frame and decodes as
 * nothing, instead of reaching `negotiate` empty and being answered with a compatibility hint about a range the peer
 * never asked for.
 */
export const ProtocolRange = Schema.Struct({
  min: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  max: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
}).check(Schema.makeFilter(range => range.min <= range.max, { message: 'a protocol range whose min is at most its max' }))
export type ProtocolRange = typeof ProtocolRange.Type

export const supportedProtocol: ProtocolRange = { min: 1, max: 3 }

/** The version a peer speaks when its frames carry no range: the frames before negotiation existed. */
export const legacyProtocol: ProtocolRange = { min: 1, max: 1 }

/** The first version with stream credits, `Lagged` and contract fingerprints. */
export const flowControlVersion = 2

/** The first version whose server may put several frames in one message, one per line (`frames.ts`). */
export const joinedFramesVersion = 3

/** The highest version both ranges contain, or `undefined` when they do not overlap. */
export const negotiate = (server: ProtocolRange, client: ProtocolRange): number | undefined => {
  const highest = Math.min(server.max, client.max)
  return highest >= Math.max(server.min, client.min) ? highest : undefined
}

/** Operation id → contract fingerprint (`operations.contracts`), for the operations this server exposes to the caller. */
export const ContractFingerprints = Schema.Record(Schema.String, Schema.String)
export type ContractFingerprints = typeof ContractFingerprints.Type

const credits = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** What one connection may send (version 2, in `Welcome`): the client refuses locally what the server would refuse. */
export const ConnectionLimits = Schema.Struct({
  /** Largest client frame, in UTF-8 bytes. */
  maxFrameBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** Invocations and streams one connection may have running at once. */
  maxInFlight: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
})
export type ConnectionLimits = typeof ConnectionLimits.Type

export const ClientFrame = Schema.Union([
  /**
   * `protocol` is the range of versions this client speaks; absent means version 1 only. `client` is what the client
   * says it is; a server from before it existed ignores the key, and a client that omits it reads as unknown.
   */
  Schema.TaggedStruct('Hello', { token: Schema.String, protocol: Schema.optional(ProtocolRange), client: Schema.optional(ClientInfo) }),
  Schema.TaggedStruct('Invoke', request),
  /**
   * `cursor` resumes a subscription. `credit` (version 2) is how many elements the server may send before it waits for
   * a `Credit`; absent means no flow control (version 1).
   */
  Schema.TaggedStruct('Stream', { ...request, cursor: Schema.optional(Schema.String), credit: Schema.optional(credits) }),
  /** Version 2: the client consumed `n` more elements of stream `id`, so the server may send `n` more. */
  Schema.TaggedStruct('Credit', { id: Schema.String, n: credits }),
  /** Cancels an `Invoke` or a `Stream` by id. */
  Schema.TaggedStruct('Cancel', { id: Schema.String }),
  /**
   * A client's liveness check on a quiet connection: the server answers `Pong`. A server that predates it answers
   * `ProtocolError`, which proves it alive just as well, so no version gates it.
   */
  Schema.TaggedStruct('Ping', { id: Schema.String }),
])
export type ClientFrame = typeof ClientFrame.Type

export const ServerFrame = Schema.Union([
  /** `protocol` is the negotiated version (absent from a version-1 server); `contracts` the exposed fingerprints (version 2). */
  Schema.TaggedStruct('Welcome', {
    participant: Participant,
    generation: GenerationInfo,
    protocol: Schema.optional(Schema.Int),
    contracts: Schema.optional(ContractFingerprints),
    limits: Schema.optional(ConnectionLimits),
  }),
  /** Sent instead of `Welcome`; the server closes the connection right after. */
  Schema.TaggedStruct('Rejected', { reason: Schema.String }),
  /** Sent instead of `Welcome` when the version ranges do not overlap; the server closes the connection right after. */
  Schema.TaggedStruct('Incompatible', { supported: ProtocolRange, hint: Schema.String }),
  Schema.TaggedStruct('Generation', { generation: GenerationInfo, contracts: Schema.optional(ContractFingerprints) }),
  Schema.TaggedStruct('Result', { id: Schema.String, output: Schema.Unknown }),
  /** `cursor` is copied from the element's own `cursor` field when it has one. */
  Schema.TaggedStruct('Element', { id: Schema.String, output: Schema.Unknown, cursor: Schema.optional(Schema.String) }),
  Schema.TaggedStruct('Complete', { id: Schema.String }),
  /**
   * Version 2: the consumer of stream `id` fell further behind than the server buffers, so the server ended that stream
   * instead of holding more. Subscribe again with `cursor` (the last element sent) to continue without a gap.
   */
  Schema.TaggedStruct('Lagged', { id: Schema.String, cursor: Schema.String }),
  Schema.TaggedStruct('Failure', { id: Schema.String, error: WireError }),
  /** A frame the server could not decode. The connection stays open. */
  Schema.TaggedStruct('ProtocolError', { message: Schema.String }),
  /** The answer to the client's `Ping` of the same id. */
  Schema.TaggedStruct('Pong', { id: Schema.String }),
])
export type ServerFrame = typeof ServerFrame.Type

/**
 * The answer to a defect: the server hit something it did not plan for, and the caller gets the id to quote, never the
 * cause. A stack names paths, tokens and library internals, so it stays on the server (`Effect.logError`) and the caller
 * reads one id it can take to `notre traces get` on that server.
 *
 * Frames keep the kernel's `WireError`: a shared stream whose source died answers `OperationFailed` with the same id in
 * its `error.cause`, because a client that speaks an older protocol would drop a tag it does not know.
 */
export class InternalError extends Schema.TaggedError<InternalError>()('InternalError', {
  correlationId: Schema.String,
  message: Schema.String,
  hint: Schema.optional(Schema.String),
}) {}

/** Every error `POST /invoke` answers with: the kernel's typed wire union, plus the one answer for a defect. */
export const HttpWireError = Schema.Union([WireError, InternalError])
export type HttpWireError = typeof HttpWireError.Type

export const encodeHttpWireError = Schema.encodeSync(HttpWireError)

/**
 * The id a defect is reported under: the trace this call runs in, which the server's own traces name, or a fresh id when
 * it failed outside any span. Never the cause itself.
 */
export const defectCorrelationId: Effect.Effect<string> = Effect.currentSpan.pipe(
  Effect.map(span => span.traceId),
  Effect.orElseSucceed(() => SecureRandom.uuidV4Unsafe()),
)

export const decodeClientFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(ClientFrame))
export const decodeServerFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerFrame))
export const encodeClientFrame = Schema.encodeSync(Schema.fromJsonString(ClientFrame))

/**
 * Frame encoders over values the transport already holds. An Element's `output` is JSON text made once per element, so
 * every subscriber of a shared stream sends the same payload bytes and only its own stream id and cursor differ.
 */
export const Frames = {
  encodeElement: (options: { readonly id: string; readonly output: string; readonly cursor: string | undefined }): string =>
    `{"_tag":"Element","id":${JSON.stringify(options.id)},"output":${options.output}${options.cursor === undefined ? '' : `,"cursor":${JSON.stringify(options.cursor)}`}}`,
}

export const encodeServerFrame = (frame: ServerFrame): string =>
  frame._tag === 'Element'
    ? Frames.encodeElement({ id: frame.id, output: JSON.stringify(frame.output) ?? 'null', cursor: frame.cursor })
    : encodeServerFrameSchema(frame)

const encodeServerFrameSchema = Schema.encodeSync(Schema.fromJsonString(ServerFrame))

const decodeCursor = Schema.decodeUnknownOption(Schema.Struct({ cursor: Schema.String }))

const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/** The resume cursor an encoded stream element carries in its own field, if it has one. */
const readCursorField = (output: unknown): string | undefined => Option.getOrUndefined(Option.map(decodeCursor(output), element => element.cursor))

/** The encoded input with its `cursor` field set, or `None` when the input is not an object and so cannot take one. */
const setInputCursor = (input: unknown, cursor: string): Option.Option<typeof Schema.JsonObject.Type> =>
  Option.map(decodeRecord(input), fields => ({ ...fields, cursor }))

/**
 * Resume cursors on the wire. The kernel's `resume` contract is the authority and it runs where the typed value still
 * exists (`streamEncodedElements`), so the transport never decodes an element to find its cursor. An operation without a
 * contract keeps the older shape: an element's own `cursor` field, and a cursor written into an object input.
 */
export const Cursor = {
  ofField: readCursorField,
  withInput: setInputCursor,
}
