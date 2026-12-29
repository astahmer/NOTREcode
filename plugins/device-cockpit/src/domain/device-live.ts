/* oxlint-disable antislop/no-export-bag -- the live frame codec and schemas are read together by the server platforms, the live view and tests; a namespace class would only add a level between them. */
import { Match, Option, Schema } from 'effect'
import { LiveFrameMalformed, LiveFrameTooLarge } from './device-errors.ts'
import { DeviceId, DeviceOrientation } from './device-values.ts'

const LIVE_FRAME_PREFIX_BYTES = 4
const LIVE_FRAME_HEADER_BYTES = 10
export const LIVE_FRAME_MAX_BYTES = 8 * 1024 * 1024

const LiveFrameKind = Schema.Literals(['screen', 'decoder', 'key', 'delta', 'jpeg', 'end'])
type LiveFrameKind = typeof LiveFrameKind.Type

const LIVE_FRAME_KIND_CODES = {
  screen: 1,
  decoder: 2,
  key: 3,
  delta: 4,
  jpeg: 5,
  end: 6,
} as const satisfies Readonly<Record<LiveFrameKind, number>>

const kindByCode = new Map<number, LiveFrameKind>([
  [LIVE_FRAME_KIND_CODES.screen, 'screen'],
  [LIVE_FRAME_KIND_CODES.decoder, 'decoder'],
  [LIVE_FRAME_KIND_CODES.key, 'key'],
  [LIVE_FRAME_KIND_CODES.delta, 'delta'],
  [LIVE_FRAME_KIND_CODES.jpeg, 'jpeg'],
  [LIVE_FRAME_KIND_CODES.end, 'end'],
])

export const LiveScreenInfo = Schema.Struct({
  width: Schema.Int.check(Schema.isGreaterThan(0)),
  height: Schema.Int.check(Schema.isGreaterThan(0)),
  orientation: DeviceOrientation.annotate({ description: 'The orientation the device reports now, never the one requested.' }),
  quarterTurns: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  inputAvailable: Schema.Boolean,
  inputUnavailableReason: Schema.NullOr(Schema.String),
})
export type LiveScreenInfo = typeof LiveScreenInfo.Type

export const LiveDecoderInfo = Schema.Struct({
  codec: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
})
export type LiveDecoderInfo = typeof LiveDecoderInfo.Type

const LiveEndInfo = Schema.Struct({ reason: Schema.NonEmptyString })
type LiveEndInfo = typeof LiveEndInfo.Type

export type LiveFrame =
  | { readonly _tag: 'screen'; readonly flags: number; readonly timestamp: number; readonly screen: LiveScreenInfo }
  | { readonly _tag: 'decoder'; readonly flags: number; readonly timestamp: number; readonly decoder: LiveDecoderInfo }
  | { readonly _tag: 'key'; readonly flags: number; readonly timestamp: number; readonly payload: Uint8Array }
  | { readonly _tag: 'delta'; readonly flags: number; readonly timestamp: number; readonly payload: Uint8Array }
  | { readonly _tag: 'jpeg'; readonly flags: number; readonly timestamp: number; readonly payload: Uint8Array }
  | { readonly _tag: 'end'; readonly flags: number; readonly timestamp: number; readonly reason: string }

type LiveFrameDecodeError = LiveFrameTooLarge | LiveFrameMalformed

export interface LiveFrameDecodeStep {
  readonly frames: ReadonlyArray<LiveFrame>
  readonly rest: Uint8Array
  readonly error: LiveFrameDecodeError | null
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

const quarterTurnsByOrientation = {
  portrait: 0,
  landscape_left: 1,
  portrait_upside_down: 2,
  landscape_right: 3,
} satisfies Readonly<Record<DeviceOrientation, 0 | 1 | 2 | 3>>

export const quarterTurnsForOrientation = (orientation: DeviceOrientation): 0 | 1 | 2 | 3 => quarterTurnsByOrientation[orientation]

const toJsonPayload = (value: unknown): Uint8Array => textEncoder.encode(JSON.stringify(value))

const payloadOf = (frame: LiveFrame): Uint8Array =>
  Match.valueTags(frame, {
    screen: frame => toJsonPayload(frame.screen),
    decoder: frame => toJsonPayload(frame.decoder),
    key: frame => frame.payload,
    delta: frame => frame.payload,
    jpeg: frame => frame.payload,
    end: frame => toJsonPayload({ reason: frame.reason }),
  })

export const encodeLiveFrame = (frame: LiveFrame): Uint8Array => {
  const payload = payloadOf(frame)
  const bodyLength = LIVE_FRAME_HEADER_BYTES + payload.length
  const bytes = new Uint8Array(LIVE_FRAME_PREFIX_BYTES + bodyLength)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  view.setUint32(0, bodyLength, false)
  bytes[4] = LIVE_FRAME_KIND_CODES[frame._tag]
  bytes[5] = frame.flags & 0xff
  view.setBigUint64(6, BigInt(Math.max(0, Math.trunc(frame.timestamp))), false)
  bytes.set(payload, 14)
  return bytes
}

const concatBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  if (left.length === 0) {
    return right
  }
  if (right.length === 0) {
    return left
  }
  const joined = new Uint8Array(left.length + right.length)
  joined.set(left, 0)
  joined.set(right, left.length)
  return joined
}

const parseJsonPayload = <A>(schema: Schema.Codec<A, unknown>, payload: Uint8Array): { readonly ok: true; readonly value: A } | { readonly ok: false } => {
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(schema))(textDecoder.decode(payload))
  return Option.isSome(decoded) ? { ok: true, value: decoded.value } : { ok: false }
}

export const decodeLiveFrameChunk = (pending: Uint8Array, chunk: Uint8Array, limit: number = LIVE_FRAME_MAX_BYTES): LiveFrameDecodeStep => {
  const bytes = concatBytes(pending, chunk)
  const frames: Array<LiveFrame> = []
  let offset = 0
  while (bytes.length - offset >= LIVE_FRAME_PREFIX_BYTES) {
    const prefix = new DataView(bytes.buffer, bytes.byteOffset + offset, LIVE_FRAME_PREFIX_BYTES)
    const bodyLength = prefix.getUint32(0, false)
    if (bodyLength > limit) {
      return {
        frames,
        rest: bytes.slice(offset),
        error: new LiveFrameTooLarge({
          length: bodyLength,
          limit,
          message: `A live video frame is ${bodyLength} bytes, over the ${limit} byte limit.`,
        }),
      }
    }
    if (bodyLength < LIVE_FRAME_HEADER_BYTES) {
      return {
        frames,
        rest: bytes.slice(offset),
        error: new LiveFrameMalformed({ message: `A live video frame declares only ${bodyLength} bytes.` }),
      }
    }
    if (bytes.length - offset < LIVE_FRAME_PREFIX_BYTES + bodyLength) {
      break
    }
    const kindCode = bytes[offset + 4] ?? 0
    const flags = bytes[offset + 5] ?? 0
    const timestampView = new DataView(bytes.buffer, bytes.byteOffset + offset + 6, 8)
    const timestampBig = timestampView.getBigUint64(0, false)
    if (timestampBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      return {
        frames,
        rest: bytes.slice(offset),
        error: new LiveFrameMalformed({ message: 'A live video frame has a timestamp too large to read.' }),
      }
    }
    const timestamp = Number(timestampBig)
    const payloadStart = offset + LIVE_FRAME_PREFIX_BYTES + LIVE_FRAME_HEADER_BYTES
    const frameEnd = offset + LIVE_FRAME_PREFIX_BYTES + bodyLength
    const payload = bytes.slice(payloadStart, frameEnd)
    offset = frameEnd
    const kind = kindByCode.get(kindCode)
    if (kind === undefined) {
      continue
    }
    if (kind === 'key' || kind === 'delta' || kind === 'jpeg') {
      frames.push({ _tag: kind, flags, timestamp, payload })
      continue
    }
    if (kind === 'screen') {
      const parsed = parseJsonPayload(LiveScreenInfo, payload)
      if (!parsed.ok) {
        return { frames, rest: bytes.slice(offset), error: new LiveFrameMalformed({ message: 'A screen frame does not carry the screen description.' }) }
      }
      frames.push({ _tag: 'screen', flags, timestamp, screen: parsed.value })
      continue
    }
    if (kind === 'decoder') {
      const parsed = parseJsonPayload(LiveDecoderInfo, payload)
      if (!parsed.ok) {
        return { frames, rest: bytes.slice(offset), error: new LiveFrameMalformed({ message: 'A decoder frame does not carry the decoder description.' }) }
      }
      frames.push({ _tag: 'decoder', flags, timestamp, decoder: parsed.value })
      continue
    }
    const parsed = parseJsonPayload(LiveEndInfo, payload)
    if (!parsed.ok) {
      return { frames, rest: bytes.slice(offset), error: new LiveFrameMalformed({ message: 'An end frame does not carry a reason.' }) }
    }
    frames.push({ _tag: 'end', flags, timestamp, reason: parsed.value.reason })
  }
  return { frames, rest: bytes.slice(offset), error: null }
}

export const LiveMedia = Schema.Literals(['h264', 'jpeg'])
export type LiveMedia = typeof LiveMedia.Type

export const LIVE_TICKET_TTL_MS = 10_000
export const LIVE_STREAM_MAX_MS = 60_000

export const LiveTicketRequest = Schema.Struct({
  threadId: Schema.NonEmptyString,
  deviceId: DeviceId,
  media: LiveMedia,
})
export type LiveTicketRequest = typeof LiveTicketRequest.Type

export const LiveTicket = Schema.Struct({
  ticket: Schema.NonEmptyString,
  viewerId: Schema.NonEmptyString,
  expiresAt: Schema.Finite,
  maxStreamMs: Schema.Finite,
  media: LiveMedia,
})
export type LiveTicket = typeof LiveTicket.Type
