import { Cause, Deferred, Effect, Exit, Match, Option, Queue, Ref, Schema, Semaphore, type Scope, Stream } from 'effect'
import {
  type PortalHead,
  type PortalOpenRequest,
  type PortalWsFrame,
  type PortalWireRecord,
  PortalWireInvalid,
  PortalWsPieces,
  type WsAssembly,
  decodeWire,
  defaultMaxPayload,
  encodeWire,
} from './wire.ts'

/**
 * The portal mux: many HTTP exchanges and WebSocket frames of one portal, multiplexed over one portal channel's
 * records. `serveMux` runs on the owner's side (it opens the local port), `clientMux` on the viewer's; both share one
 * binary record format (`wire.ts`) and one writer lock, so records of different streams may interleave but never split.
 */
export interface PortalDuplex<E = never> {
  readonly send: (record: Uint8Array) => Effect.Effect<void, E>
  readonly receive: Effect.Effect<Uint8Array, E>
}

/** Streams one channel carries at once: a browser opens a few connections and 32 leaves room without unbounded state. */
const maxStreams = 32

/** Bytes a viewer grants before the owner must wait: the viewer consumed them, so its queue stays near one window. */
const streamWindowBytes = 1024 * 1024

/** Credit is returned in quarter-megabyte steps: one record each way per 256 KiB, not one per chunk. */
const windowStepBytes = 256 * 1024

/** What a queued frame costs besides its content, so a flood of tiny or empty frames is bounded too. */
const frameOverheadBytes = 64

/**
 * The credit one WebSocket frame takes, at most one window (`streamWindowBytes`, the most a viewer grants before it
 * reads), counted the same on both sides: a larger frame could never be paid for, so it is refused instead of stalling
 * the socket. A close always goes through.
 */
const frameCost = (frame: PortalWsFrame) => (frame._tag === 'Close' ? 0 : frameOverheadBytes + (frame._tag === 'Text' ? frame.text.length : frame.bytes.length))

/** What a receiver gathers of one frame's pieces at most: text is counted as three bytes per UTF-16 unit. */
const assemblyBytes = 3 * streamWindowBytes

/** The owner reset one stream: the local app refused, or the exchange failed midway. */
class PortalStreamRefused extends Schema.TaggedError<PortalStreamRefused>()('PortalStreamRefused', {
  reason: Schema.String,
  /** The same reason as a sentence, which is what a browser page or a CLI prints. */
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The whole portal channel ended: the portal closed, the carrier dropped, or the viewer disconnected. */
class PortalChannelClosed extends Schema.TaggedError<PortalChannelClosed>()('PortalChannelClosed', {
  reason: Schema.String,
  /** The same reason as a sentence, which is what a browser page or a CLI prints. */
  message: Schema.String,
  hint: Schema.String,
}) {}

const closed = (reason: string) =>
  new PortalChannelClosed({
    reason,
    message: reason,
    hint: 'Reconnect the portal: open it again from the thread, or run `notre portals attach` with its link.',
  })

const refused = (reason: string) =>
  new PortalStreamRefused({
    reason,
    message: reason,
    hint: 'Reload the portal page; if the local app is not running, ask the owner to start it and open the portal again.',
  })

const unexpectedRecord = (record: PortalWireRecord, where: 'owner' | 'viewer') =>
  new PortalWireInvalid({
    reason: 'unexpected',
    message: `the ${where} received a ${record._tag} record, which only the other side sends`,
    hint: 'Reconnect the portal so both installations speak the same wire format.',
  })

/**
 * A normal end, which nobody needs to hear about: the owner closed the fiber (an interruption), or a producer finished
 * its stream and signaled `Cause.Done`, which is how an ended queue reads.
 */
const endedNormally = (cause: Cause.Cause<unknown>): boolean =>
  Cause.hasInterruptsOnly(cause) || cause.reasons.every(reason => Cause.isFailReason(reason) && Cause.isDone(reason.error))

/**
 * What a best-effort write does with the cause that ended it. A normal end stays quiet; anything else is a record that
 * never reached the other side — the reset a viewer reads as its error, or the reason a channel ended — and it would
 * otherwise vanish with the fiber.
 */
const logUnlessNormalEnd =
  (what: string) =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<void> =>
    endedNormally(cause) ? Effect.void : Effect.logWarning(what, cause)

/** One HTTP request as it travels a portal stream: the head, and a body the mux sends as `Body` records. */
interface PortalHttpRequest {
  readonly method: string
  readonly path: string
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly body?: Stream.Stream<Uint8Array, unknown> | undefined
}

interface PortalUpgradeRequest {
  readonly path: string
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly protocols?: ReadonlyArray<string> | undefined
}

/** The request the owner's handler sees: the wire head, plus the body as a stream of `Body` records. */
export type PortalRequest = PortalOpenRequest & { readonly body: Stream.Stream<Uint8Array, unknown> }

/** What the owner's handler answers: a local HTTP response, or an open WebSocket to pump frames through. */
export type PortalHttpAnswer<E = never> = {
  readonly _tag: 'Http'
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Stream.Stream<Uint8Array, E>
}

export type PortalWsAnswer<E = never> = {
  readonly _tag: 'Ws'
  /** Response headers of the `101`, such as the selected subprotocol. */
  readonly headers: Readonly<Record<string, string>>
  readonly send: (frame: PortalWsFrame) => Effect.Effect<void, E>
  /** The next frames from the local WebSocket; a `Close` frame ends the stream. */
  readonly receive: Effect.Effect<ReadonlyArray<PortalWsFrame>, E>
}

export type PortalAnswer<E = never> = PortalHttpAnswer<E> | PortalWsAnswer<E>

export interface ServeMuxOptions<E = never, R = never> {
  readonly duplex: PortalDuplex<E>
  /** Carries one stream's request to the owner's local server. */
  readonly open: (request: PortalRequest) => Effect.Effect<PortalAnswer<E>, E, R>
  /** The largest record the channel carries, header included. Defaults to 16 KiB. */
  readonly maxPayload?: number | undefined
  /** A short reason to put in a `Reset`; never a path, a header or a body. Defaults to the failure's message. */
  readonly refusalReason?: ((error: E) => string) | undefined
  /**
   * Ends the whole channel: when it completes, every stream the owner still holds is reset with the reason it answers and
   * the mux stops. The portal closing or expiring is that, so a viewer waiting on a request reads why at once instead of
   * waiting for a channel that went quiet.
   */
  readonly end?: Effect.Effect<string, never, R> | undefined
}

const formatMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') return error.message
  return 'the portal stream failed'
}

const short = (text: string) => (text.length > 300 ? `${text.slice(0, 297)}...` : text)

/**
 * The default `Reset` reason: a tagged error's own reason (`PortalForwardRefused: unreachable`) instead of its message,
 * which may name a path or a header. Anything else falls back to the message, shortened.
 */
const formatRefusal = (error: unknown): string => {
  if (typeof error === 'object' && error !== null) {
    const tag = '_tag' in error && typeof error._tag === 'string' ? error._tag : undefined
    const reason = 'reason' in error && typeof error.reason === 'string' ? error.reason : undefined
    if (reason !== undefined) return tag === undefined ? reason : `${tag}: ${reason}`
  }
  return short(formatMessage(error))
}

const concat = (parts: ReadonlyArray<Uint8Array>) => {
  const length = parts.reduce((total, part) => total + part.length, 0)
  const out = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const split = (bytes: Uint8Array, size: number): ReadonlyArray<Uint8Array> => {
  if (bytes.length === 0) return []
  if (bytes.length <= size) return [bytes]
  const pieces: Array<Uint8Array> = []
  for (let offset = 0; offset < bytes.length; offset += size) pieces.push(bytes.subarray(offset, offset + size))
  return pieces
}

interface HostStream {
  readonly body: Queue.Queue<Uint8Array, Cause.Done>
  readonly frames: Queue.Queue<PortalWsFrame, Cause.Done>
  /** Bytes the viewer allowed for this stream's `Data` records and WebSocket frames; the viewer returns them with `Window`. */
  readonly credit: Semaphore.Semaphore
  /** The viewer's WebSocket frame whose pieces are still arriving. */
  readonly assembly: WsAssembly
  /** Bytes of the viewer's upload and frames queued here that the local app has not read yet: at most one window. */
  readonly held: Ref.Ref<number>
  /** Bytes the local app read since the last `Window` this side sent, returned to the viewer in quarter-megabyte steps. */
  readonly read: Ref.Ref<number>
}

/**
 * The owner's side of one portal channel: decodes `Open` records, runs `open` per stream (concurrently) and frames each
 * answer back. A small answer travels as one `HeadFull` record; a larger one as `Head`, `Data`* and `End`, with the
 * viewer's credit bounding how far ahead the owner may write.
 */
export const serveMux = Effect.fn('mux serve')(function* <E, R = never>(
  options: ServeMuxOptions<E, R>,
): Effect.fn.Return<void, E | PortalWireInvalid, R | Scope.Scope> {
  const maxPayload = options.maxPayload ?? defaultMaxPayload
  const maxDataBytes = maxPayload - 5
  const writer = yield* Semaphore.make(1)
  const streams = yield* Ref.make(new Map<number, HostStream>())
  const reasonOf = options.refusalReason ?? formatRefusal

  const write = (record: PortalWireRecord): Effect.Effect<void, E | PortalWireInvalid> =>
    encodeWire(record, { maxPayload }).pipe(Effect.flatMap(bytes => writer.withPermit(options.duplex.send(bytes))))

  const writeData = (streamId: number, credit: Semaphore.Semaphore, bytes: Uint8Array) =>
    Effect.forEach(split(bytes, maxDataBytes), piece => Effect.andThen(credit.take(piece.length), write({ _tag: 'Data', stream: streamId, bytes: piece })), {
      discard: true,
    })

  const runHttp = (streamId: number, credit: Semaphore.Semaphore, answer: PortalHttpAnswer<E>): Effect.Effect<void, E | PortalWireInvalid> =>
    Effect.gen(function* () {
      const head: PortalHead = { status: answer.status, headers: answer.headers }
      let buffered: Array<Uint8Array> = []
      let bufferedBytes = 0
      let streaming = false
      const flush = Effect.gen(function* () {
        yield* write({ _tag: 'Head', stream: streamId, head })
        streaming = true
        const pending = concat(buffered)
        buffered = []
        bufferedBytes = 0
        yield* writeData(streamId, credit, pending)
      })
      yield* Stream.runForEach(answer.body, bytes =>
        Effect.suspend(() => {
          if (streaming) return writeData(streamId, credit, bytes)
          if (bufferedBytes + bytes.length <= maxDataBytes) {
            buffered.push(bytes)
            bufferedBytes += bytes.length
            return Effect.void
          }
          return flush.pipe(Effect.andThen(writeData(streamId, credit, bytes)))
        }),
      )
      if (streaming) {
        yield* write({ _tag: 'End', stream: streamId })
        return
      }
      const full = concat(buffered)
      // A response that fits one record is one record; a body too large only for the framed head falls back.
      const coalesced = yield* Effect.matchEffect(write({ _tag: 'HeadFull', stream: streamId, head, bytes: full }), {
        onFailure: error => (error instanceof PortalWireInvalid && error.reason === 'too-large' ? Effect.succeed(false) : Effect.fail(error)),
        onSuccess: () => Effect.succeed(true),
      })
      if (coalesced) return
      yield* flush
      yield* writeData(streamId, credit, full)
      yield* write({ _tag: 'End', stream: streamId })
    })

  /** The local app read `cost` bytes of the viewer's: return them as credit once they add up to a step. */
  const grant = (streamId: number, state: HostStream, cost: number): Effect.Effect<void, E | PortalWireInvalid> =>
    Effect.gen(function* () {
      yield* Ref.update(state.held, held => held - cost)
      const total = yield* Ref.updateAndGet(state.read, read => read + cost)
      if (total < windowStepBytes) return
      yield* Ref.set(state.read, 0)
      yield* write({ _tag: 'Window', stream: streamId, bytes: total })
    })

  const runWs = (streamId: number, state: HostStream, answer: PortalWsAnswer<E>): Effect.Effect<void, E | PortalWireInvalid> =>
    Effect.gen(function* () {
      yield* write({ _tag: 'Head', stream: streamId, head: { status: 101, headers: answer.headers } })
      const outbound = Effect.gen(function* () {
        for (;;) {
          const frames = yield* answer.receive
          for (const frame of frames) {
            if (frame._tag === 'Close') return yield* write({ _tag: 'WsClose', stream: streamId, close: { code: frame.code, reason: frame.reason } })
            if (frameCost(frame) > streamWindowBytes) {
              // 1009 is WebSocket's own "message too big": both ends read why the socket closed.
              const close = { code: 1009, reason: short(PortalWsPieces.tooLarge(frameCost(frame), streamWindowBytes).message) }
              yield* answer.send({ _tag: 'Close', ...close })
              return yield* write({ _tag: 'WsClose', stream: streamId, close })
            }
            // Not read until the viewer took what it already has: the local app then waits on its own socket.
            yield* state.credit.take(frameCost(frame))
            yield* Effect.forEach(PortalWsPieces.records(streamId, frame, { maxPayload }), write, { discard: true })
          }
        }
      })
      // The viewer's frames end on its `WsClose` or when the channel ends; either way this direction is done.
      const inbound = Stream.runForEach(Stream.fromQueue(state.frames), frame => Effect.andThen(answer.send(frame), grant(streamId, state, frameCost(frame))))
      const finished = yield* Effect.raceFirst(Effect.result(outbound), Effect.result(inbound))
      if (finished._tag === 'Failure')
        yield* write({ _tag: 'WsClose', stream: streamId, close: { code: 1011, reason: short(formatMessage(finished.failure)) } })
    })

  const runStream = (streamId: number, request: PortalOpenRequest, state: HostStream): Effect.Effect<void, E | PortalWireInvalid, R> =>
    Effect.gen(function* () {
      const body = Stream.fromQueue(state.body).pipe(Stream.tap(bytes => grant(streamId, state, bytes.length)))
      const answer = yield* Effect.result(options.open({ ...request, body }))
      if (answer._tag === 'Failure') {
        // A refused request still ends its body, so a stream the owner never reads does not keep a queue open.
        yield* Queue.end(state.body)
        return yield* write({ _tag: 'Reset', stream: streamId, reason: reasonOf(answer.failure) })
      }
      if (answer.success._tag === 'Ws') return yield* runWs(streamId, state, answer.success)
      return yield* runHttp(streamId, state.credit, answer.success)
    })

  const cleanup = (streamId: number) =>
    Effect.gen(function* () {
      const state = (yield* Ref.get(streams)).get(streamId)
      if (state !== undefined) {
        yield* Queue.end(state.body)
        yield* Queue.end(state.frames)
      }
      yield* Ref.update(streams, map => {
        const next = new Map(map)
        next.delete(streamId)
        return next
      })
    })

  // A stream that failed after its head was sent has no better answer than a reset; the viewer turns it into an error.
  const guarded = (streamId: number, effect: Effect.Effect<void, E | PortalWireInvalid, R>): Effect.Effect<void, E | PortalWireInvalid, R> =>
    Effect.catchCause(effect, cause => {
      // A defect is a bug, not a refusal; an interruption is the channel shutting down and has no viewer to answer.
      if (Cause.hasDies(cause)) return Effect.failCause(cause)
      const failure = Cause.findErrorOption(cause)
      if (Option.isNone(failure)) return Effect.void
      const reason = failure.value instanceof PortalWireInvalid ? short(failure.value.message) : reasonOf(failure.value)
      // Best effort: when the channel itself is gone, the reset has nowhere to go.
      return write({ _tag: 'Reset', stream: streamId, reason }).pipe(
        Effect.catchCause(logUnlessNormalEnd(`the portal reset for stream ${streamId} never reached the other side`)),
      )
    }).pipe(Effect.ensuring(cleanup(streamId)))

  /** Resets every stream this side still holds: a viewer waiting on one reads the reason, not a silent channel. */
  const endAll = (reason: string) =>
    Effect.gen(function* () {
      const held = yield* Ref.getAndSet(streams, new Map())
      yield* Effect.forEach(
        [...held.keys()],
        streamId =>
          write({ _tag: 'Reset', stream: streamId, reason: short(reason) }).pipe(
            Effect.catchCause(logUnlessNormalEnd(`the portal reset for stream ${streamId} never reached the other side`)),
          ),
        { discard: true },
      )
    })

  /**
   * Queues `cost` bytes of the viewer's for the local app, or resets the stream when the viewer wrote past the window it
   * was given: a slow local app then holds at most one window per stream here, never the whole upload.
   */
  const admit = (streamId: number, state: HostStream, cost: number): Effect.Effect<boolean, E | PortalWireInvalid> =>
    Effect.gen(function* () {
      const held = yield* Ref.updateAndGet(state.held, total => total + cost)
      if (held <= streamWindowBytes) return true
      yield* Queue.end(state.body)
      yield* Queue.end(state.frames)
      yield* cleanup(streamId)
      yield* write({ _tag: 'Reset', stream: streamId, reason: 'the viewer wrote past the window the owner gave it' })

      return false
    })

  const receive = Effect.gen(function* () {
    for (;;) {
      const record = yield* decodeWire(yield* options.duplex.receive, { maxPayload })
      yield* Match.value(record).pipe(
        Match.tag('Open', open =>
          Effect.gen(function* () {
            const state: HostStream = {
              body: yield* Queue.unbounded<Uint8Array, Cause.Done>(),
              frames: yield* Queue.unbounded<PortalWsFrame, Cause.Done>(),
              credit: yield* Semaphore.make(0),
              assembly: PortalWsPieces.assembly(assemblyBytes),
              held: yield* Ref.make(0),
              read: yield* Ref.make(0),
            }
            yield* Ref.update(streams, map => new Map(map).set(open.stream, state))
            yield* guarded(open.stream, runStream(open.stream, open.request, state)).pipe(Effect.forkScoped)
          }),
        ),
        Match.tag('Body', 'BodyEnd', body =>
          Effect.gen(function* () {
            const state = (yield* Ref.get(streams)).get(body.stream)
            if (state === undefined) return
            if (body._tag === 'BodyEnd') return yield* Queue.end(state.body)
            if (yield* admit(body.stream, state, body.bytes.length)) yield* Queue.offer(state.body, body.bytes)
          }),
        ),
        Match.tag('Window', grant =>
          Effect.gen(function* () {
            const state = (yield* Ref.get(streams)).get(grant.stream)
            if (state !== undefined) yield* state.credit.release(grant.bytes)
          }),
        ),
        Match.tag('WsText', 'WsBinary', 'WsTextPart', 'WsBinaryPart', piece =>
          Effect.gen(function* () {
            const state = (yield* Ref.get(streams)).get(piece.stream)
            if (state === undefined) return
            const frame = yield* PortalWsPieces.assemble(state.assembly, piece)
            if (frame !== undefined && (yield* admit(piece.stream, state, frameCost(frame)))) yield* Queue.offer(state.frames, frame)
          }),
        ),
        Match.tag('WsClose', close =>
          Effect.gen(function* () {
            const state = (yield* Ref.get(streams)).get(close.stream)
            if (state === undefined) return
            yield* Queue.offer(state.frames, { _tag: 'Close', ...close.close })
            yield* Queue.end(state.frames)
          }),
        ),
        Match.tag('Reset', reset =>
          Effect.gen(function* () {
            const state = (yield* Ref.get(streams)).get(reset.stream)
            if (state === undefined) return
            yield* Queue.end(state.body)
            yield* Queue.end(state.frames)
            yield* cleanup(reset.stream)
          }),
        ),
        Match.orElse(other => Effect.fail(unexpectedRecord(other, 'owner'))),
      )
    }
  })

  if (options.end === undefined) return yield* receive
  // Whichever ends the channel first wins; an `end` that lands while streams are open answers each of them first.
  yield* Effect.raceFirst(receive, Effect.flatMap(options.end, endAll))
})

/** A response head, then the body as a stream the viewer consumes under its own credit. */
export interface PortalConversation<E = never> {
  readonly head: PortalHead
  readonly body: Stream.Stream<Uint8Array, PortalStreamRefused | PortalChannelClosed | PortalWireInvalid | E>
}

export type PortalUpgrade<E = never> =
  | {
      readonly _tag: 'Upgraded'
      readonly head: PortalHead
      readonly frames: Stream.Stream<PortalWsFrame, PortalStreamRefused | PortalChannelClosed | PortalWireInvalid | E>
      readonly send: (frame: PortalWsFrame) => Effect.Effect<void, PortalStreamRefused | PortalChannelClosed | PortalWireInvalid | E>
    }
  | {
      readonly _tag: 'Refused'
      readonly head: PortalHead
      readonly body: Stream.Stream<Uint8Array, PortalStreamRefused | PortalChannelClosed | PortalWireInvalid | E>
    }

type PortalMuxError<E = never> = PortalStreamRefused | PortalChannelClosed | PortalWireInvalid | E

export interface PortalClient<E = never> {
  readonly request: (request: PortalHttpRequest) => Effect.Effect<PortalConversation<E>, PortalMuxError<E>>
  readonly upgrade: (request: PortalUpgradeRequest) => Effect.Effect<PortalUpgrade<E>, PortalMuxError<E>>
}

interface ClientStream {
  readonly head: Deferred.Deferred<PortalHead, PortalStreamRefused | PortalChannelClosed>
  readonly body: Queue.Queue<Uint8Array, PortalStreamRefused | PortalChannelClosed | Cause.Done>
  readonly frames: Queue.Queue<PortalWsFrame, PortalStreamRefused | PortalChannelClosed | Cause.Done>
  /** Bytes the consumer took since the last `Window`, so credit is returned in quarter-megabyte steps. */
  readonly consumed: Ref.Ref<number>
  /** The owner's WebSocket frame whose pieces are still arriving. */
  readonly assembly: WsAssembly
  /** One frame's pieces go out together, so two sends on this stream never interleave theirs. */
  readonly sending: Semaphore.Semaphore
  /** Bytes of upload and frames the owner still accepts on this stream; one window to start, returned with `Window`. */
  readonly credit: Semaphore.Semaphore
  /** Done when the stream ended, so an upload or a send waiting for credit stops instead of waiting forever. */
  readonly finished: Deferred.Deferred<void>
}

export interface ClientMuxOptions<E = never> {
  readonly duplex: PortalDuplex<E>
  readonly maxPayload?: number | undefined
}

/**
 * The viewer's side of one portal channel: opens streams (at most `maxStreams` at once) and routes the owner's records
 * back to them. Credit is returned after the consumer takes the bytes, so an unread response stops the owner instead of
 * buffering on the viewer.
 */
export const clientMux = Effect.fn('client mux')(function* <E>(options: ClientMuxOptions<E>): Effect.fn.Return<PortalClient<E>, never, Scope.Scope> {
  const maxPayload = options.maxPayload ?? defaultMaxPayload
  const maxDataBytes = maxPayload - 5
  const scope = yield* Effect.scope
  const writer = yield* Semaphore.make(1)
  const permits = yield* Semaphore.make(maxStreams)
  const streams = yield* Ref.make(new Map<number, ClientStream>())
  const ending = yield* Ref.make<Option.Option<PortalChannelClosed>>(Option.none())
  const nextId = yield* Ref.make(1)

  const write = (record: PortalWireRecord): Effect.Effect<void, E | PortalWireInvalid> =>
    encodeWire(record, { maxPayload }).pipe(Effect.flatMap(bytes => writer.withPermit(options.duplex.send(bytes))))

  const forget = (streamId: number) =>
    Ref.update(streams, map => {
      const next = new Map(map)
      next.delete(streamId)
      return next
    })

  const dispatch = (record: PortalWireRecord): Effect.Effect<void, E | PortalWireInvalid> =>
    Effect.gen(function* () {
      const stream = (yield* Ref.get(streams)).get(record.stream)
      // A record for a stream this side already released is a race of the reset path, not a protocol error.
      if (stream === undefined) return
      yield* Match.value(record).pipe(
        Match.tag('Head', head => Deferred.succeed(stream.head, head.head)),
        Match.tag('HeadFull', full =>
          Effect.gen(function* () {
            yield* Deferred.succeed(stream.head, full.head)
            yield* Queue.offer(stream.body, full.bytes)
            yield* Queue.end(stream.body)
            yield* Deferred.succeed(stream.finished, undefined)
            yield* forget(full.stream)
          }),
        ),
        Match.tag('Data', data => Queue.offer(stream.body, data.bytes)),
        Match.tag('End', end =>
          Effect.gen(function* () {
            yield* Queue.end(stream.body)
            yield* Deferred.succeed(stream.finished, undefined)
            yield* forget(end.stream)
          }),
        ),
        Match.tag('Reset', reset =>
          Effect.gen(function* () {
            const refusal = refused(reset.reason)
            yield* Deferred.done(stream.head, Exit.fail(refusal))
            yield* Queue.fail(stream.body, refusal)
            yield* Queue.fail(stream.frames, refusal)
            yield* Deferred.succeed(stream.finished, undefined)
            yield* forget(reset.stream)
          }),
        ),
        Match.tag('WsText', 'WsBinary', 'WsTextPart', 'WsBinaryPart', piece =>
          Effect.gen(function* () {
            const frame = yield* PortalWsPieces.assemble(stream.assembly, piece)
            if (frame !== undefined) yield* Queue.offer(stream.frames, frame)
          }),
        ),
        Match.tag('WsClose', close =>
          Effect.gen(function* () {
            yield* Queue.offer(stream.frames, { _tag: 'Close', ...close.close })
            yield* Queue.end(stream.frames)
            yield* Deferred.succeed(stream.finished, undefined)
            yield* forget(close.stream)
          }),
        ),
        Match.tag('Window', grant => stream.credit.release(grant.bytes)),
        Match.orElse(other => Effect.fail(unexpectedRecord(other, 'viewer'))),
      )
    })

  const reader = Effect.gen(function* () {
    for (;;) {
      const record = yield* decodeWire(yield* options.duplex.receive, { maxPayload })
      yield* dispatch(record)
    }
  }).pipe(
    // A portal channel ending is how a portal closes: fail every stream that waited on it. A defect is not a close.
    Effect.catchCause(cause => {
      const failure = Cause.findErrorOption(cause)
      if (Option.isNone(failure)) return Effect.failCause(cause)
      return Effect.gen(function* () {
        const closure = closed(formatMessage(failure.value))
        yield* Ref.set(ending, Option.some(closure))
        const pending = yield* Ref.getAndSet(streams, new Map())
        for (const stream of pending.values()) {
          yield* Deferred.done(stream.head, Exit.fail(closure))
          yield* Queue.fail(stream.body, closure)
          yield* Queue.fail(stream.frames, closure)
          yield* Deferred.succeed(stream.finished, undefined)
        }
      })
    }),
  )
  yield* Effect.forkIn(reader, scope)

  const begin = (
    open: PortalOpenRequest,
  ): Effect.Effect<{ readonly streamId: number; readonly stream: ClientStream; readonly release: Effect.Effect<void> }, PortalMuxError<E>> =>
    Effect.gen(function* () {
      yield* permits.take(1)
      const streamId = yield* Ref.getAndUpdate(nextId, id => id + 1)
      const stream: ClientStream = {
        head: yield* Deferred.make<PortalHead, PortalStreamRefused | PortalChannelClosed>(),
        body: yield* Queue.unbounded<Uint8Array, PortalStreamRefused | PortalChannelClosed | Cause.Done>(),
        frames: yield* Queue.unbounded<PortalWsFrame, PortalStreamRefused | PortalChannelClosed | Cause.Done>(),
        consumed: yield* Ref.make(0),
        assembly: PortalWsPieces.assembly(assemblyBytes),
        sending: yield* Semaphore.make(1),
        credit: yield* Semaphore.make(streamWindowBytes),
        finished: yield* Deferred.make<void>(),
      }
      yield* Ref.update(streams, map => new Map(map).set(streamId, stream))
      const release = permits.release(1).pipe(Effect.andThen(forget(streamId)))
      const closure = yield* Ref.get(ending)
      if (Option.isSome(closure)) {
        yield* release
        return yield* Effect.fail(closure.value)
      }
      const started = yield* Effect.result(
        write({ _tag: 'Open', stream: streamId, request: open }).pipe(
          // The owner may write a full window before the viewer consumed anything.
          Effect.andThen(write({ _tag: 'Window', stream: streamId, bytes: streamWindowBytes })),
        ),
      )
      if (started._tag === 'Failure') {
        yield* release
        return yield* Effect.fail(started.failure)
      }

      return { streamId, stream, release }
    })

  const failStream = (streamId: number, stream: ClientStream, reason: string) =>
    Effect.gen(function* () {
      const refusal = refused(reason)
      yield* Deferred.done(stream.head, Exit.fail(refusal))
      yield* Queue.fail(stream.body, refusal)
      yield* Queue.fail(stream.frames, refusal)
      yield* Deferred.succeed(stream.finished, undefined)
      yield* write({ _tag: 'Reset', stream: streamId, reason: short(reason) }).pipe(
        Effect.catchCause(logUnlessNormalEnd(`the portal reset for stream ${streamId} never reached the other side`)),
      )
    })

  const upload = (streamId: number, stream: ClientStream, body: Stream.Stream<Uint8Array, unknown> | undefined) =>
    Effect.gen(function* () {
      if (body !== undefined) {
        yield* Stream.runForEachWhile(body, bytes =>
          Effect.gen(function* () {
            for (const piece of split(bytes, maxDataBytes)) {
              // The owner's local app is slow to read: wait for its credit, or stop when the stream already ended.
              if (!(yield* pay(stream, piece.length))) return false
              yield* write({ _tag: 'Body', stream: streamId, bytes: piece })
            }

            return true
          }),
        )
      }
      if (Option.isSome(yield* Deferred.poll(stream.finished))) return
      yield* write({ _tag: 'BodyEnd', stream: streamId })
    }).pipe(
      Effect.catchCause(cause => {
        if (Cause.hasDies(cause)) return Effect.failCause(cause)
        const failure = Cause.findErrorOption(cause)
        if (Option.isNone(failure)) return Effect.void
        return failStream(streamId, stream, formatMessage(failure.value))
      }),
    )

  /** Takes `cost` of the owner's credit: `false` when the stream ended first, and nothing is to be sent any more. */
  const pay = (stream: ClientStream, cost: number): Effect.Effect<boolean> =>
    Effect.raceFirst(Effect.as(stream.credit.take(cost), true), Effect.as(Deferred.await(stream.finished), false))

  /** Returns the credit of what the consumer took, once it adds up to a step. */
  const consume = (streamId: number, stream: ClientStream, bytes: number) =>
    Effect.gen(function* () {
      const total = yield* Ref.updateAndGet(stream.consumed, consumed => consumed + bytes)
      if (total < windowStepBytes) return
      yield* write({ _tag: 'Window', stream: streamId, bytes: total })
      yield* Ref.set(stream.consumed, 0)
    })

  /** The returned stream owns the stream's permit: it returns when the body ends, fails, or the caller drops it. */
  const conversation = (streamId: number, stream: ClientStream, release: Effect.Effect<void>) =>
    Stream.fromQueue(stream.body).pipe(
      Stream.tap(bytes => consume(streamId, stream, bytes.length)),
      Stream.ensuring(release),
    )

  /** A browser that left without a close still ends the owner's socket, which may be waiting for it to read. */
  const leave = (streamId: number) =>
    Effect.gen(function* () {
      if (!(yield* Ref.get(streams)).has(streamId)) return
      yield* write({ _tag: 'WsClose', stream: streamId, close: { code: 1000, reason: 'the viewer left' } }).pipe(
        Effect.catchCause(logUnlessNormalEnd(`the portal close for stream ${streamId} never reached the other side`)),
      )
    })

  const request = (request: PortalHttpRequest) =>
    Effect.gen(function* () {
      const { streamId, stream, release } = yield* begin({
        method: request.method,
        path: request.path,
        headers: request.headers ?? {},
        upgrade: false,
        protocols: [],
      })
      // The body goes out while the answer may already come back: a form POST is answered after its body, not before.
      yield* Effect.forkIn(upload(streamId, stream, request.body), scope)
      const head = yield* Deferred.await(stream.head).pipe(Effect.catch(error => release.pipe(Effect.andThen(Effect.fail(error)))))

      return { head, body: conversation(streamId, stream, release) } satisfies PortalConversation<E>
    })

  const upgrade = (request: PortalUpgradeRequest) =>
    Effect.gen(function* () {
      const { streamId, stream, release } = yield* begin({
        method: 'GET',
        path: request.path,
        headers: request.headers ?? {},
        upgrade: true,
        protocols: request.protocols ?? [],
      })
      const head = yield* Deferred.await(stream.head).pipe(Effect.catch(error => release.pipe(Effect.andThen(Effect.fail(error)))))

      if (head.status !== 101) return { _tag: 'Refused', head, body: conversation(streamId, stream, release) } satisfies PortalUpgrade<E>
      return {
        _tag: 'Upgraded',
        head,
        frames: Stream.fromQueue(stream.frames).pipe(
          Stream.tap(frame => consume(streamId, stream, frameCost(frame))),
          Stream.ensuring(Effect.andThen(leave(streamId), release)),
        ),
        send: (frame: PortalWsFrame) => {
          if (frame._tag === 'Close') return write({ _tag: 'WsClose', stream: streamId, close: { code: frame.code, reason: frame.reason } })
          if (frameCost(frame) > streamWindowBytes) return Effect.fail(PortalWsPieces.tooLarge(frameCost(frame), streamWindowBytes))
          return stream.sending.withPermit(
            Effect.gen(function* () {
              if (!(yield* pay(stream, frameCost(frame)))) return yield* Effect.fail(refused('the WebSocket already closed'))
              yield* Effect.forEach(PortalWsPieces.records(streamId, frame, { maxPayload }), write, { discard: true })
            }),
          )
        },
      } satisfies PortalUpgrade<E>
    })

  return { request, upgrade } satisfies PortalClient<E>
})
