import { describe, expect, it } from '@effect/vitest'
import { LiveFrameMalformed, LiveFrameTooLarge } from '../../src/domain/device-errors.ts'
import { LIVE_FRAME_MAX_BYTES, decodeLiveFrameChunk, encodeLiveFrame } from '../../src/domain/device-live.ts'
import type { LiveFrame, LiveFrameDecodeStep } from '../../src/domain/device-live.ts'

const screenFrame: LiveFrame = {
  _tag: 'screen',
  flags: 0,
  timestamp: 100_000,
  screen: {
    width: 300,
    height: 650,
    orientation: 'portrait',
    quarterTurns: 0,
    inputAvailable: true,
    inputUnavailableReason: null,
  },
}

const decoderFrame: LiveFrame = {
  _tag: 'decoder',
  flags: 1,
  timestamp: 200_000,
  decoder: { codec: 'avc1.42C01F' },
}

const keyFrame: LiveFrame = { _tag: 'key', flags: 1, timestamp: 300_000, payload: new Uint8Array([0, 0, 0, 1, 0x65, 1, 2]) }
const deltaFrame: LiveFrame = { _tag: 'delta', flags: 0, timestamp: 400_000, payload: new Uint8Array([0, 0, 1, 0x41, 9]) }
const jpegFrame: LiveFrame = { _tag: 'jpeg', flags: 0, timestamp: 500_000, payload: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }
const endFrame: LiveFrame = { _tag: 'end', flags: 0, timestamp: 600_000, reason: 'max-lifetime' }

const frameShape = (frame: LiveFrame) =>
  frame._tag === 'key' || frame._tag === 'delta' || frame._tag === 'jpeg' ? { ...frame, payload: Array.from(frame.payload) } : frame

const concat = (...chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

const decodeAll = (bytes: Uint8Array): ReadonlyArray<LiveFrame> => {
  const step = decodeLiveFrameChunk(new Uint8Array(0), bytes)
  expect(step.error).toBeNull()
  expect(step.rest.length).toBe(0)
  return step.frames
}

describe('live frame codec', () => {
  it('round trips every kind of frame with its flags and timestamp', () => {
    const frames = [screenFrame, decoderFrame, keyFrame, deltaFrame, jpegFrame, endFrame]
    const decoded = decodeAll(concat(...frames.map(encodeLiveFrame)))
    expect(decoded.map(frameShape)).toEqual(frames.map(frameShape))
  })

  it('keeps a decoder description when present and leaves it out when absent', () => {
    const described: LiveFrame = {
      _tag: 'decoder',
      flags: 0,
      timestamp: 1,
      decoder: { codec: 'avc1.42E01E', description: 'A2DAEz8=' },
    }
    expect(decodeAll(encodeLiveFrame(described)).map(frameShape)).toEqual([described])
    expect(decodeAll(encodeLiveFrame(decoderFrame)).map(frameShape)).toEqual([decoderFrame])
  })

  it('reads several frames in one chunk and frames cut at every byte position', () => {
    const frames = [screenFrame, decoderFrame, keyFrame, endFrame]
    const bytes = concat(...frames.map(encodeLiveFrame))
    expect(decodeAll(bytes).map(frameShape)).toEqual(frames.map(frameShape))
    for (let cut = 0; cut <= bytes.length; cut += 1) {
      const first = decodeLiveFrameChunk(new Uint8Array(0), bytes.slice(0, cut))
      expect(first.error).toBeNull()
      const second = decodeLiveFrameChunk(first.rest, bytes.slice(cut))
      expect(second.error).toBeNull()
      expect(second.rest.length).toBe(0)
      expect([...first.frames, ...second.frames].map(frameShape)).toEqual(frames.map(frameShape))
    }
  })

  it('skips an unknown kind and keeps reading the frames around it', () => {
    const unknown = new Uint8Array(4 + 10 + 2)
    const view = new DataView(unknown.buffer)
    view.setUint32(0, 12, false)
    unknown[4] = 99
    unknown[5] = 7
    view.setBigUint64(6, 42n, false)
    unknown[14] = 1
    unknown[15] = 2
    const bytes = concat(encodeLiveFrame(screenFrame), unknown, encodeLiveFrame(endFrame))
    const decoded = decodeAll(bytes)
    expect(decoded.map(frameShape)).toEqual([screenFrame, endFrame].map(frameShape))
  })

  it('keeps the frame size limit at 8 MiB', () => {
    expect(LIVE_FRAME_MAX_BYTES).toBe(8 * 1024 * 1024)
  })

  it('answers a typed error when a length is over the limit', () => {
    const bytes = new Uint8Array(4)
    new DataView(bytes.buffer).setUint32(0, 4096, false)
    const step: LiveFrameDecodeStep = decodeLiveFrameChunk(new Uint8Array(0), bytes, 1024)
    expect(step.frames).toEqual([])
    expect(step.error).toBeInstanceOf(LiveFrameTooLarge)
    expect(step.error).toMatchObject({ _tag: 'LiveFrameTooLarge', length: 4096, limit: 1024 })
  })

  it('answers a typed error when a frame is too short to hold its header', () => {
    const bytes = new Uint8Array(4)
    new DataView(bytes.buffer).setUint32(0, 5, false)
    const step = decodeLiveFrameChunk(new Uint8Array(0), bytes)
    expect(step.error).toBeInstanceOf(LiveFrameMalformed)
    expect(step.error?._tag).toBe('LiveFrameMalformed')
  })

  it('answers a typed error for malformed screen, decoder and end JSON', () => {
    const text = new TextEncoder().encode('not json')
    for (const kind of [1, 2, 6]) {
      const bodyLength = 10 + text.length
      const bytes = new Uint8Array(4 + bodyLength)
      const view = new DataView(bytes.buffer)
      view.setUint32(0, bodyLength, false)
      bytes[4] = kind
      bytes.set(text, 14)
      const step = decodeLiveFrameChunk(new Uint8Array(0), bytes)
      expect(step.error).toBeInstanceOf(LiveFrameMalformed)
      expect(step.frames).toEqual([])
    }
  })

  it('answers a typed error when a timestamp is above MAX_SAFE_INTEGER', () => {
    const payload = new TextEncoder().encode(JSON.stringify({ reason: 'done' }))
    const bodyLength = 10 + payload.length
    const bytes = new Uint8Array(4 + bodyLength)
    const view = new DataView(bytes.buffer)
    view.setUint32(0, bodyLength, false)
    bytes[4] = 6
    view.setBigUint64(6, BigInt(Number.MAX_SAFE_INTEGER) + 1n, false)
    bytes.set(payload, 14)
    const step = decodeLiveFrameChunk(new Uint8Array(0), bytes)
    expect(step.error).toBeInstanceOf(LiveFrameMalformed)
    expect(step.frames).toEqual([])
  })
})
