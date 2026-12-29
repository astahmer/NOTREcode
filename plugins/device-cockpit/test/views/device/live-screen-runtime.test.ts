import { describe, expect, it } from '@effect/vitest'
import {
  LIVE_ERROR_DEVICE_GONE,
  LIVE_ERROR_NO_VIDEO,
  LIVE_RETRY_CONNECTION_FAILED,
  LIVE_RETRY_DECODER_RESTARTED,
  LIVE_STREAM_FAILED_TEXT,
  LIVE_WAITING_TEXT,
  liveInputDisconnectedText,
  liveLeaseEndedText,
} from '../../../src/domain/device-live-copy.ts'
import {
  LIVE_DECODE_MAX_QUEUED_FRAMES,
  LIVE_FIRST_PICTURE_TIMEOUT_MS,
  LIVE_KEY_WAIT_MS,
  LIVE_RETRY_DELAY_MS,
  LIVE_WAITING_PILL_DELAY_MS,
  liveRenewalDelay,
} from '../../../src/domain/device-live-control.ts'
import { encodeLiveFrame } from '../../../src/domain/device-live.ts'
import type { LiveFrame, LiveMedia, LiveTicket, LiveTicketRequest } from '../../../src/domain/device-live.ts'
import type { LiveInputBatch } from '../../../src/domain/device-input.ts'
import type { DeviceOrientation } from '../../../src/domain/device-values.ts'
import type { LiveDisplayLayout } from '../../../src/domain/device-live-display.ts'
import type {
  LiveDecoderFactory,
  LiveDecoderFrame,
  LivePictureSource,
  LiveScreenInputControl,
  LiveScreenRuntime,
  LiveScreenScheduler,
  LiveScreenSurface,
  LiveScreenRpc,
  LiveVideoDecoder,
} from '../../../src/ui/device/live-screen-runtime.ts'
import { createLiveScreenRuntime } from '../../../src/ui/device/live-screen-runtime.ts'
import type { LiveScreenState } from '../../../src/ui/device/live-screen-state.ts'

const settle = async (rounds = 20): Promise<void> => {
  for (let index = 0; index < rounds; index += 1) {
    await Promise.resolve()
  }
}

class ManualScheduler implements LiveScreenScheduler {
  nowMs = 0
  nextHandle = 1
  readonly timers = new Map<number, { readonly at: number; readonly callback: () => void }>()
  readonly frames = new Map<number, () => void>()

  now = (): number => this.nowMs

  setTimeout = (callback: () => void, milliseconds: number): number => {
    const handle = this.nextHandle
    this.nextHandle += 1
    this.timers.set(handle, { at: this.nowMs + Math.max(0, milliseconds), callback })
    return handle
  }

  clearTimeout = (handle: number): void => {
    this.timers.delete(handle)
  }

  requestAnimationFrame = (callback: () => void): number => {
    const handle = this.nextHandle
    this.nextHandle += 1
    this.frames.set(handle, callback)
    return handle
  }

  cancelAnimationFrame = (handle: number): void => {
    this.frames.delete(handle)
  }

  advance(milliseconds: number): void {
    const target = this.nowMs + milliseconds
    for (;;) {
      let next: { readonly handle: number; readonly at: number; readonly callback: () => void } | null = null
      for (const [handle, timer] of this.timers) {
        if (timer.at <= target && (next === null || timer.at < next.at)) {
          next = { ...timer, handle }
        }
      }
      if (next === null) {
        break
      }
      this.timers.delete(next.handle)
      this.nowMs = next.at
      next.callback()
    }
    this.nowMs = target
  }

  frame(): void {
    const pending = [...this.frames.values()]
    this.frames.clear()
    for (const callback of pending) {
      callback()
    }
  }
}

interface FakeSurface extends LiveScreenSurface {
  rectValue: { left: number; top: number; width: number; height: number }
  focusCount: number
  captures: Array<number>
  releases: Array<number>
  clears: number
  draws: Array<{ readonly width: number; readonly height: number; readonly image: CanvasImageSource }>
  layouts: Array<LiveDisplayLayout>
}

const makeSurface = (): FakeSurface => {
  const surface: FakeSurface = {
    rectValue: { left: 10, top: 20, width: 200, height: 400 },
    focusCount: 0,
    captures: [],
    releases: [],
    clears: 0,
    draws: [],
    layouts: [],
    rect: () => surface.rectValue,
    focus: () => {
      surface.focusCount += 1
    },
    setPointerCapture: pointerId => {
      surface.captures.push(pointerId)
    },
    releasePointerCapture: pointerId => {
      surface.releases.push(pointerId)
    },
    clear: () => {
      surface.clears += 1
    },
    drawRaw: (image, width, height) => {
      surface.draws.push({ image, width, height })
    },
    applyLayout: layout => {
      surface.layouts.push(layout)
    },
  }
  return surface
}

class FakeDecoder implements LiveVideoDecoder {
  state: 'unconfigured' | 'configured' | 'closed' = 'unconfigured'
  decodeQueueSize = 0
  configures: Array<{ readonly codec: string; readonly description: Uint8Array | null }> = []
  decodes: Array<{ readonly type: 'key' | 'delta'; readonly timestamp: number; readonly data: Uint8Array }> = []
  resets = 0
  closes = 0
  readonly handlers: { readonly output: (frame: LiveDecoderFrame) => void; readonly error: (error: unknown) => void }

  constructor(handlers: { readonly output: (frame: LiveDecoderFrame) => void; readonly error: (error: unknown) => void }) {
    this.handlers = handlers
  }

  configure(codec: string, description: Uint8Array | null): void {
    if (codec === 'throw') {
      throw new Error('unsupported codec')
    }
    this.configures.push({ codec, description })
    this.state = 'configured'
  }

  decode(type: 'key' | 'delta', timestamp: number, data: Uint8Array): void {
    if (this.state !== 'configured') {
      throw new Error('decoder is not configured')
    }
    this.decodes.push({ type, timestamp, data })
  }

  reset(): void {
    this.resets += 1
    this.decodeQueueSize = 0
    this.state = 'unconfigured'
  }

  close(): void {
    this.closes += 1
    this.state = 'closed'
  }
}

interface FakeDecoderFactory {
  available: boolean
  readonly decoders: Array<FakeDecoder>
  readonly jpegRequests: Array<Uint8Array>
  readonly jpegPending: Array<{ readonly resolve: (frame: LiveDecoderFrame) => void; readonly reject: (error: unknown) => void }>
  readonly decodedFrames: Array<{ readonly closeCount: number; readonly width: number; readonly height: number }>
  readonly factory: LiveDecoderFactory
  nextDecoded(width?: number, height?: number): { readonly image: CanvasImageSource; readonly frame: LiveDecoderFrame; readonly closed: () => number }
  nextJpegFrame(width?: number, height?: number): { readonly image: CanvasImageSource; readonly frame: LiveDecoderFrame; readonly closed: () => number }
  resolveJpeg(width?: number, height?: number): void
  rejectJpeg(error?: unknown): void
}

const makeDecoderFactory = (available = true): FakeDecoderFactory => {
  const decoders: Array<FakeDecoder> = []
  const jpegRequests: Array<Uint8Array> = []
  const jpegPending: Array<{ readonly resolve: (frame: LiveDecoderFrame) => void; readonly reject: (error: unknown) => void }> = []
  const decodedFrames: Array<{ readonly closeCount: number; readonly width: number; readonly height: number }> = []
  let jpegInFlight: Promise<LiveDecoderFrame> | null = null
  const factoryState: FakeDecoderFactory = {
    available,
    decoders,
    jpegRequests,
    jpegPending,
    decodedFrames,
    nextDecoded: (width = 300, height = 650) => {
      const image: CanvasImageSource = Object.create(null)
      const record = { closeCount: 0, width, height }
      decodedFrames.push(record)
      return {
        image,
        closed: () => record.closeCount,
        frame: {
          image,
          width,
          height,
          close: () => {
            record.closeCount += 1
          },
        },
      }
    },
    nextJpegFrame: (width = 300, height = 650) => factoryState.nextDecoded(width, height),
    resolveJpeg: (width, height) => {
      const pending = jpegPending.shift()
      if (pending === undefined) {
        throw new Error('no jpeg request is waiting')
      }
      pending.resolve(factoryState.nextJpegFrame(width, height).frame)
    },
    rejectJpeg: (error = new Error('bad jpeg')) => {
      const pending = jpegPending.shift()
      if (pending === undefined) {
        throw new Error('no jpeg request is waiting')
      }
      pending.reject(error)
    },
    factory: {
      get available() {
        return factoryState.available
      },
      create: handlers => {
        const decoder = new FakeDecoder(handlers)
        decoders.push(decoder)
        return decoder
      },
      decodeJpeg: payload => {
        jpegRequests.push(payload)
        const promise = new Promise<LiveDecoderFrame>((resolve, reject) => {
          jpegPending.push({ resolve, reject })
        })
        jpegInFlight = promise
        void jpegInFlight
        return promise
      },
    },
  }
  return factoryState
}

class FakeChunkQueue implements AsyncIterable<Uint8Array> {
  private readonly chunks: Array<Uint8Array> = []
  private readonly waiters: Array<{ readonly resolve: (result: IteratorResult<Uint8Array>) => void; readonly reject: (error: unknown) => void }> = []
  private ended = false
  private failure: Error | null = null
  private failed = false

  push(chunk: Uint8Array): void {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) {
      waiter.resolve({ done: false, value: chunk })
    } else {
      this.chunks.push(chunk)
    }
  }

  pushFrame(frame: LiveFrame): void {
    this.push(encodeLiveFrame(frame))
  }

  end(): void {
    this.ended = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.resolve({ done: true, value: undefined })
    }
  }

  fail(error: Error): void {
    this.failed = true
    this.failure = error
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(error)
    }
  }

  next(): Promise<IteratorResult<Uint8Array>> {
    const chunk = this.chunks.shift()
    if (chunk !== undefined) {
      return Promise.resolve({ done: false, value: chunk })
    }
    if (this.failed) {
      return Promise.reject(this.failure)
    }
    if (this.ended) {
      return Promise.resolve({ done: true, value: undefined })
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject })
    })
  }

  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    return this
  }
}

interface FakeInputFailure {
  readonly _tag: string
  readonly reason?: string
  readonly message?: string
}

interface FakeRpc {
  readonly rpc: LiveScreenRpc
  readonly ticketRequests: Array<LiveTicketRequest>
  readonly streams: Array<{ readonly ticket: string; readonly signal: AbortSignal; readonly queue: FakeChunkQueue }>
  readonly inputCalls: Array<{
    readonly batch: LiveInputBatch
    readonly resolve: (ack: { readonly batchSeq: number }) => void
    readonly reject: (error: FakeInputFailure) => void
  }>
  autoAck: boolean
  readonly sentBatches: Array<LiveInputBatch>
  ticketBehavior: ((request: LiveTicketRequest) => Promise<LiveTicket>) | null
}

const makeRpc = (scheduler: ManualScheduler, options: { readonly maxStreamMs?: number } = {}): FakeRpc => {
  let ticketIndex = 0
  let viewerIndex = 0
  const ticketRequests: Array<LiveTicketRequest> = []
  const streams: Array<{ readonly ticket: string; readonly signal: AbortSignal; readonly queue: FakeChunkQueue }> = []
  const inputCalls: FakeRpc['inputCalls'] = []
  const sentBatches: Array<LiveInputBatch> = []
  const state: FakeRpc = {
    ticketRequests,
    streams,
    inputCalls,
    autoAck: true,
    sentBatches,
    ticketBehavior: null,
    rpc: {
      requestTicket: request => {
        ticketRequests.push(request)
        if (state.ticketBehavior !== null) {
          return state.ticketBehavior(request)
        }
        ticketIndex += 1
        viewerIndex += 1
        return Promise.resolve({
          ticket: `ticket-${ticketIndex}`,
          viewerId: `viewer-${viewerIndex}`,
          expiresAt: scheduler.now() + 10_000,
          maxStreamMs: options.maxStreamMs ?? 60_000,
          media: request.media,
        })
      },
      openStream: (ticket, signal) => {
        const queue = new FakeChunkQueue()
        signal.addEventListener('abort', () => {
          queue.end()
        })
        streams.push({ ticket, signal, queue })
        return Promise.resolve(queue)
      },
      sendInput: batch => {
        const deferred = {
          batch: { ...batch, events: [...batch.events] },
          resolve: (_ack: { readonly batchSeq: number }) => {},
          reject: (_error: FakeInputFailure) => {},
        }
        const promise = new Promise<{ readonly batchSeq: number }>((resolve, reject) => {
          deferred.resolve = resolve
          deferred.reject = reject
        })
        inputCalls.push(deferred)
        if (state.autoAck) {
          sentBatches.push(deferred.batch)
          deferred.resolve({ batchSeq: batch.batchSeq })
        }
        return promise
      },
    },
  }
  return state
}

const screenFrame = (
  overrides: Partial<{
    readonly width: number
    readonly height: number
    readonly orientation: DeviceOrientation
    readonly quarterTurns: 0 | 1 | 2 | 3
    readonly inputAvailable: boolean
    readonly inputUnavailableReason: string | null
  }> = {},
): LiveFrame => ({
  _tag: 'screen',
  flags: 0,
  timestamp: 0,
  screen: {
    width: overrides.width ?? 300,
    height: overrides.height ?? 650,
    orientation: overrides.orientation ?? 'portrait',
    quarterTurns: overrides.quarterTurns ?? 0,
    inputAvailable: overrides.inputAvailable ?? true,
    inputUnavailableReason: overrides.inputUnavailableReason ?? null,
  },
})

const decoderFrame = (codec = 'avc1.42C01F', description?: string): LiveFrame => ({
  _tag: 'decoder',
  flags: 0,
  timestamp: 0,
  decoder: description === undefined ? { codec } : { codec, description },
})

const keyFrame = (bytes = [0, 0, 0, 1, 0x65, 1]): LiveFrame => ({ _tag: 'key', flags: 1, timestamp: 0, payload: new Uint8Array(bytes) })
const deltaFrame = (bytes = [0, 0, 1, 0x41, 2]): LiveFrame => ({ _tag: 'delta', flags: 0, timestamp: 0, payload: new Uint8Array(bytes) })
const jpegFrame = (bytes = [0xff, 0xd8, 0xff, 0xd9]): LiveFrame => ({ _tag: 'jpeg', flags: 0, timestamp: 0, payload: new Uint8Array(bytes) })
const endFrame = (reason: string): LiveFrame => ({ _tag: 'end', flags: 0, timestamp: 0, reason })

const keyInput = (overrides: Partial<Parameters<LiveScreenRuntime['keyDown']>[0]> = {}): Parameters<LiveScreenRuntime['keyDown']>[0] => ({
  code: 'KeyA',
  key: 'a',
  meta: false,
  ctrl: false,
  alt: false,
  shift: false,
  ...overrides,
})

interface Harness {
  readonly runtime: LiveScreenRuntime
  readonly scheduler: ManualScheduler
  readonly surface: FakeSurface
  readonly decoders: FakeDecoderFactory
  readonly rpc: FakeRpc
  readonly states: Array<LiveScreenState>
  readonly sources: Array<LivePictureSource | null>
  readonly controls: Array<LiveScreenInputControl | null>
  readonly canvas: HTMLCanvasElement
  readonly currentState: () => LiveScreenState
}

const setup = (
  options: {
    readonly platform?: 'ios' | 'android'
    readonly decoderAvailable?: boolean
    readonly maxStreamMs?: number
    readonly withCallbacks?: boolean
  } = {},
): Harness => {
  const scheduler = new ManualScheduler()
  const surface = makeSurface()
  const decoders = makeDecoderFactory(options.decoderAvailable ?? true)
  const rpc = makeRpc(scheduler, options.maxStreamMs === undefined ? {} : { maxStreamMs: options.maxStreamMs })
  const states: Array<LiveScreenState> = []
  const sources: Array<LivePictureSource | null> = []
  const controls: Array<LiveScreenInputControl | null> = []
  const canvas: HTMLCanvasElement = Object.create(null)
  const runtime = createLiveScreenRuntime({
    threadId: 'thread-1',
    deviceId: 'device-1',
    platform: options.platform ?? 'ios',
    canvas,
    surface,
    rpc: rpc.rpc,
    decoder: decoders.factory,
    scheduler,
    onState: state => {
      states.push(state)
    },
    onPictureSource:
      options.withCallbacks === true
        ? source => {
            sources.push(source)
          }
        : null,
    onInputControl:
      options.withCallbacks === true
        ? control => {
            controls.push(control)
          }
        : null,
  })
  return {
    runtime,
    scheduler,
    surface,
    decoders,
    rpc,
    states,
    sources,
    controls,
    canvas,
    currentState: () =>
      states.at(-1) ?? {
        phase: 'connecting',
        hasPicture: false,
        error: null,
        retryDetail: null,
        waitingPill: null,
        inputPill: null,
        inputConnected: false,
        orientation: null,
        media: null,
      },
  }
}

const startStream = async (harness: Harness, media: LiveMedia = 'h264') => {
  harness.runtime.start()
  await settle()
  expect(harness.rpc.ticketRequests).toHaveLength(1)
  expect(harness.rpc.ticketRequests[0]?.media).toBe(media)
  expect(harness.rpc.streams).toHaveLength(1)
  return harness.rpc.streams[0]!
}

const presentH264 = async (harness: Harness, streamIndex = 0, options: { readonly screen?: LiveFrame; readonly decoder?: LiveFrame } = {}) => {
  const stream = harness.rpc.streams[streamIndex]!
  stream.queue.pushFrame(options.screen ?? screenFrame())
  stream.queue.pushFrame(options.decoder ?? decoderFrame())
  stream.queue.pushFrame(keyFrame())
  await settle()
  const decoder = harness.decoders.decoders.at(-1)
  if (decoder === undefined) {
    throw new Error('no decoder was created')
  }
  const decoded = harness.decoders.nextDecoded()
  decoder.handlers.output(decoded.frame)
  await settle()
  return decoded
}

describe('live screen runtime: connection and decoding', () => {
  it('draws raw h264 frames on the mounted canvas, reports the picture source and clears it on dispose', async () => {
    const harness = setup({ withCallbacks: true })
    const stream = await startStream(harness)
    expect(harness.currentState()).toMatchObject({ phase: 'connecting', hasPicture: false, orientation: null, media: null })
    expect(harness.runtime.sendTouch).toBeTypeOf('function')
    expect(harness.controls).toHaveLength(1)

    stream.queue.pushFrame(screenFrame({ width: 1180, height: 2556 }))
    stream.queue.pushFrame(decoderFrame('avc1.640033', 'AQID'))
    stream.queue.pushFrame(keyFrame())
    await settle()
    const decoder = harness.decoders.decoders[0]!
    expect(decoder.configures).toEqual([{ codec: 'avc1.640033', description: new Uint8Array([1, 2, 3]) }])
    expect(decoder.decodes.map(call => call.type)).toEqual(['key'])
    expect(harness.currentState()).toMatchObject({ phase: 'connecting', hasPicture: false, orientation: 'portrait', media: 'h264' })
    expect(harness.surface.draws).toHaveLength(0)

    const decoded = harness.decoders.nextDecoded(1180, 2556)
    decoder.handlers.output(decoded.frame)
    await settle()
    expect(decoded.closed()).toBe(1)
    expect(harness.surface.draws).toEqual([{ image: decoded.image, width: 1180, height: 2556 }])
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true, orientation: 'portrait', media: 'h264', inputConnected: true })
    expect(harness.sources).toEqual([{ canvas: harness.canvas, stream: 'h264', orientation: 'portrait' }])

    const moved = harness.decoders.nextDecoded(1180, 2556)
    decoder.handlers.output(moved.frame)
    await settle()
    expect(moved.closed()).toBe(1)
    expect(harness.surface.draws).toHaveLength(2)

    await harness.runtime.dispose()
    expect(harness.sources.at(-1)).toBeNull()
    expect(harness.controls.at(-1)).toBeNull()
    expect(harness.rpc.streams[0]?.signal.aborted).toBe(true)
  })

  it('reconfigures when the decoder description repeats mid-stream and closes frames from the replaced decoder', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    const first = await presentH264(harness)
    expect(first.closed()).toBe(1)
    const oldDecoder = harness.decoders.decoders[0]!

    stream.queue.pushFrame(decoderFrame('avc1.640033', 'BAUG'))
    stream.queue.pushFrame(deltaFrame())
    stream.queue.pushFrame(keyFrame())
    await settle()
    expect(oldDecoder.closes).toBe(1)
    const newDecoder = harness.decoders.decoders[1]!
    expect(newDecoder.configures).toEqual([{ codec: 'avc1.640033', description: new Uint8Array([4, 5, 6]) }])
    expect(newDecoder.decodes.map(call => call.type)).toEqual(['key'])

    const stale = harness.decoders.nextDecoded()
    oldDecoder.handlers.output(stale.frame)
    await settle()
    expect(stale.closed()).toBe(1)
    expect(harness.surface.draws).toHaveLength(1)

    const fresh = harness.decoders.nextDecoded()
    newDecoder.handlers.output(fresh.frame)
    await settle()
    expect(fresh.closed()).toBe(1)
    expect(harness.surface.draws).toHaveLength(2)
  })

  it('drops deltas until a key and resets a decoder whose queue has grown past a few frames', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    stream.queue.pushFrame(screenFrame())
    stream.queue.pushFrame(decoderFrame())
    stream.queue.pushFrame(deltaFrame())
    await settle()
    const decoder = harness.decoders.decoders[0]!
    expect(decoder.decodes).toEqual([])

    stream.queue.pushFrame(keyFrame())
    await settle()
    expect(decoder.decodes.map(call => call.type)).toEqual(['key'])

    decoder.decodeQueueSize = LIVE_DECODE_MAX_QUEUED_FRAMES
    stream.queue.pushFrame(deltaFrame())
    await settle()
    expect(decoder.resets).toBe(1)
    expect(decoder.decodes).toHaveLength(1)

    decoder.decodeQueueSize = LIVE_DECODE_MAX_QUEUED_FRAMES
    stream.queue.pushFrame(keyFrame())
    await settle()
    expect(decoder.resets).toBe(2)
    expect(decoder.decodes.map(call => call.type)).toEqual(['key', 'key'])
  })

  it('reconfigures after a queue reset and only resumes on a key frame', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    stream.queue.pushFrame(screenFrame())
    stream.queue.pushFrame(decoderFrame())
    stream.queue.pushFrame(keyFrame())
    await settle()
    const decoder = harness.decoders.decoders[0]!
    decoder.handlers.output(harness.decoders.nextDecoded().frame)
    await settle()
    expect(decoder.configures).toHaveLength(1)

    decoder.decodeQueueSize = LIVE_DECODE_MAX_QUEUED_FRAMES
    stream.queue.pushFrame(deltaFrame())
    await settle()
    expect(decoder.resets).toBe(1)
    expect(decoder.state).toBe('configured')
    expect(decoder.configures).toHaveLength(2)

    stream.queue.pushFrame(deltaFrame())
    stream.queue.pushFrame(keyFrame())
    await settle()
    expect(decoder.decodes.map(call => call.type)).toEqual(['key', 'key'])
    expect(harness.rpc.streams).toHaveLength(1)
  })

  it('waits a second for a key after a lost decode, keeps the picture, then reconnects with the growing delay', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    await presentH264(harness)
    const decoder = harness.decoders.decoders[0]!
    const drawsBefore = harness.surface.draws.length
    decoder.decodeQueueSize = LIVE_DECODE_MAX_QUEUED_FRAMES
    stream.queue.pushFrame(deltaFrame())
    await settle()
    expect(decoder.resets).toBe(1)
    expect(harness.rpc.ticketRequests).toHaveLength(1)
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true })
    harness.scheduler.advance(LIVE_KEY_WAIT_MS - 1)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(1)
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true })
    harness.scheduler.advance(1)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(1)
    expect(harness.currentState()).toMatchObject({ phase: 'connecting', hasPicture: true, retryDetail: LIVE_RETRY_CONNECTION_FAILED })
    expect(harness.surface.draws).toHaveLength(drawsBefore)
    expect(harness.surface.clears).toBe(0)
    harness.scheduler.advance(LIVE_RETRY_DELAY_MS - 1)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(1)
    harness.scheduler.advance(1)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(2)
    expect(harness.rpc.streams[0]?.signal.aborted).toBe(true)
  })

  it('cancels the key wait when the key arrives before a second and does not reconnect for paused frames', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    await presentH264(harness)
    const decoder = harness.decoders.decoders[0]!
    decoder.decodeQueueSize = LIVE_DECODE_MAX_QUEUED_FRAMES
    stream.queue.pushFrame(deltaFrame())
    await settle()
    expect(decoder.resets).toBe(1)
    stream.queue.pushFrame(keyFrame())
    await settle()
    expect(decoder.decodes.map(call => call.type)).toEqual(['key', 'key'])
    harness.scheduler.advance(LIVE_KEY_WAIT_MS * 4)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(1)

    const quiet = setup()
    const quietStream = await startStream(quiet)
    await presentH264(quiet)
    quiet.scheduler.advance(6000)
    await settle()
    expect(quiet.rpc.ticketRequests).toHaveLength(1)
    expect(quiet.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true })
    expect(quietStream.queue).toBeDefined()
  })

  it('does not arm the key wait on the first connection or while hidden', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    stream.queue.pushFrame(screenFrame())
    stream.queue.pushFrame(decoderFrame())
    await settle()
    harness.scheduler.advance(LIVE_KEY_WAIT_MS + 100)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(1)
    expect(harness.currentState()).toMatchObject({ phase: 'connecting', hasPicture: false })

    const hidden = setup()
    const hiddenStream = await startStream(hidden)
    await presentH264(hidden)
    const decoder = hidden.decoders.decoders[0]!
    decoder.decodeQueueSize = LIVE_DECODE_MAX_QUEUED_FRAMES
    hiddenStream.queue.pushFrame(deltaFrame())
    await settle()
    expect(decoder.resets).toBe(1)
    hidden.runtime.setVisible(false)
    expect(hidden.scheduler.timers.size).toBe(0)
    hidden.scheduler.advance(5000)
    await settle()
    expect(hidden.rpc.ticketRequests).toHaveLength(1)
  })

  it('recovers on the same connection when a key arrives after a decoder error, else falls back once', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    await presentH264(harness)
    const first = harness.decoders.decoders[0]!
    first.handlers.error(new Error('decoder failed'))
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(1)
    expect(harness.surface.clears).toBe(0)
    expect(harness.decoders.decoders).toHaveLength(2)
    const replacement = harness.decoders.decoders[1]!
    stream.queue.pushFrame(keyFrame())
    await settle()
    expect(replacement.decodes.map(call => call.type)).toEqual(['key'])
    harness.scheduler.advance(LIVE_KEY_WAIT_MS * 3)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(1)
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true })

    const lost = setup()
    const lostStream = await startStream(lost)
    await presentH264(lost)
    lost.decoders.decoders[0]!.handlers.error(new Error('decoder failed'))
    await settle()
    expect(lost.rpc.ticketRequests).toHaveLength(1)
    lost.scheduler.advance(LIVE_KEY_WAIT_MS)
    await settle()
    expect(lost.currentState()).toMatchObject({ phase: 'connecting', hasPicture: true, retryDetail: LIVE_RETRY_DECODER_RESTARTED })
    expect(lost.rpc.ticketRequests).toHaveLength(2)
    expect(lost.rpc.ticketRequests.at(-1)?.media).toBe('jpeg')
    expect(lostStream.queue).toBeDefined()
  })

  it('uses JPEG tickets when WebCodecs is unavailable and keeps at most one JPEG decode waiting', async () => {
    const harness = setup({ decoderAvailable: false })
    const stream = await startStream(harness, 'jpeg')
    stream.queue.pushFrame(screenFrame())
    stream.queue.pushFrame(jpegFrame([1]))
    stream.queue.pushFrame(jpegFrame([2]))
    stream.queue.pushFrame(jpegFrame([3]))
    await settle()
    expect(harness.decoders.jpegRequests).toHaveLength(1)
    expect(harness.decoders.jpegRequests[0]).toEqual(new Uint8Array([1]))
    expect(harness.decoders.jpegPending).toHaveLength(1)

    harness.decoders.resolveJpeg()
    await settle()
    expect(harness.surface.draws).toHaveLength(1)
    expect(harness.decoders.jpegRequests).toHaveLength(2)
    expect(harness.decoders.jpegRequests[1]).toEqual(new Uint8Array([3]))
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', media: 'jpeg', hasPicture: true })

    harness.decoders.resolveJpeg()
    await settle()
    expect(harness.surface.draws).toHaveLength(2)
    expect(harness.decoders.decodedFrames.every(frame => frame.closeCount === 1)).toBe(true)
  })

  it('falls back to JPEG tickets when the h264 decoder fails and keeps the last picture', async () => {
    const harness = setup({ withCallbacks: true })
    const stream = await startStream(harness)
    await presentH264(harness)
    const firstDecoder = harness.decoders.decoders[0]!
    stream.queue.pushFrame(decoderFrame('throw'))
    await settle()
    expect(firstDecoder.closes).toBe(1)
    expect(harness.surface.draws).toHaveLength(1)
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true })
    harness.scheduler.advance(LIVE_KEY_WAIT_MS)
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'connecting', hasPicture: true, retryDetail: LIVE_RETRY_DECODER_RESTARTED })
    await settle()
    expect(harness.rpc.ticketRequests.at(-1)?.media).toBe('jpeg')
    expect(harness.rpc.streams).toHaveLength(2)
    const jpegStream = harness.rpc.streams[1]!
    jpegStream.queue.pushFrame(screenFrame())
    jpegStream.queue.pushFrame(jpegFrame())
    await settle()
    harness.decoders.resolveJpeg()
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', media: 'jpeg', hasPicture: true })
    expect(harness.sources.at(-1)).toMatchObject({ stream: 'jpeg' })
  })

  it('shows the decoder error on Android instead of falling back to JPEG', async () => {
    const harness = setup({ platform: 'android', withCallbacks: true })
    const stream = await startStream(harness)
    await presentH264(harness)
    const firstDecoder = harness.decoders.decoders[0]!
    stream.queue.pushFrame(decoderFrame('throw'))
    await settle()
    expect(firstDecoder.closes).toBe(1)
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true })
    harness.scheduler.advance(LIVE_KEY_WAIT_MS)
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'error', hasPicture: false, error: 'Video decoder: unsupported codec' })
    expect(harness.rpc.ticketRequests).toHaveLength(1)
    expect(harness.rpc.ticketRequests.at(-1)?.media).toBe('h264')
    expect(harness.sources.at(-1)).toBeNull()
  })

  it('reports null to the picture source callback when a fatal error removes the picture', async () => {
    const harness = setup({ withCallbacks: true })
    const stream = await startStream(harness)
    await presentH264(harness)
    expect(harness.sources.at(-1)).toEqual({ canvas: harness.canvas, stream: 'h264', orientation: 'portrait' })
    stream.queue.pushFrame(endFrame('device-closed'))
    await settle()
    expect(harness.currentState().phase).toBe('error')
    expect(harness.sources.at(-1)).toBeNull()
  })

  it('presents a JPEG seed still in an h264 stream before the first decoded frame', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    stream.queue.pushFrame(screenFrame())
    stream.queue.pushFrame(jpegFrame([0xff]))
    await settle()
    harness.decoders.resolveJpeg()
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true, media: 'h264' })
    expect(harness.surface.draws).toHaveLength(1)
    const decoder = harness.decoders.decoders[0]
    void decoder
  })
  it('ignores and closes a JPEG still that resolves after a decoded H.264 frame', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    stream.queue.pushFrame(screenFrame())
    stream.queue.pushFrame(jpegFrame([0xff]))
    stream.queue.pushFrame(decoderFrame())
    stream.queue.pushFrame(keyFrame())
    await settle()
    expect(harness.decoders.jpegRequests).toHaveLength(1)
    const decoder = harness.decoders.decoders[0]!
    decoder.handlers.output(harness.decoders.nextDecoded(300, 650).frame)
    await settle()
    expect(harness.surface.draws).toHaveLength(1)

    harness.decoders.resolveJpeg()
    await settle()
    expect(harness.surface.draws).toHaveLength(1)
    expect(harness.decoders.decodedFrames.at(-1)?.closeCount).toBe(1)

    stream.queue.pushFrame(jpegFrame([0xfe]))
    await settle()
    expect(harness.decoders.jpegRequests).toHaveLength(1)
  })
})

describe('live screen runtime: layout and pointer input', () => {
  it('lays out every rotation, scales the frame to the viewport and normalises pointer corners', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    harness.runtime.setViewport(500, 500)
    stream.queue.pushFrame(screenFrame({ width: 300, height: 650, orientation: 'portrait', quarterTurns: 0 }))
    stream.queue.pushFrame(decoderFrame())
    stream.queue.pushFrame(keyFrame())
    await settle()
    const decoder = harness.decoders.decoders[0]!
    decoder.handlers.output(harness.decoders.nextDecoded(300, 650).frame)
    await settle()
    const portrait = harness.surface.layouts.at(-1)!
    expect(portrait.rotationDegrees).toBe(0)
    expect(portrait.frameHeight).toBe(500)
    expect(portrait.frameWidth / portrait.frameHeight).toBeCloseTo(300 / 650, 5)

    for (const [orientation, quarterTurns, rotation] of [
      ['landscape_left', 1, 90],
      ['portrait_upside_down', 2, 180],
      ['landscape_right', 3, 270],
    ] as const) {
      stream.queue.pushFrame(screenFrame({ width: 300, height: 650, orientation, quarterTurns }))
      await settle()
      const layout = harness.surface.layouts.at(-1)!
      expect(layout.rotationDegrees).toBe(rotation)
      expect(layout.quarterTurns).toBe(quarterTurns)
      if (quarterTurns % 2 === 1) {
        expect(layout.frameWidth / layout.frameHeight).toBeCloseTo(650 / 300, 5)
        expect(layout.canvasCssWidth).toBeCloseTo(layout.frameHeight, 5)
        expect(layout.canvasCssHeight).toBeCloseTo(layout.frameWidth, 5)
      }
    }

    harness.surface.rectValue = { left: 10, top: 20, width: 200, height: 400 }
    expect(harness.runtime.pointerDown({ pointerId: 1, button: 0, clientX: 10, clientY: 20, pointerType: 'mouse' })).toBe(true)
    expect(harness.surface.focusCount).toBe(1)
    expect(harness.surface.captures).toEqual([1])
    expect(harness.runtime.pointerMove({ pointerId: 1, clientX: 110, clientY: 220 })).toBe(true)
    expect(harness.runtime.pointerUp({ pointerId: 1, clientX: 210, clientY: 420 })).toBe(true)
    expect(harness.surface.releases).toEqual([1])
    expect(harness.runtime.pointerDown({ pointerId: 2, button: 0, clientX: 10, clientY: 20, pointerType: 'mouse' })).toBe(true)
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches[0]?.events).toEqual([
      { _tag: 'pointer', action: 'begin', x: 0, y: 0 },
      { _tag: 'pointer', action: 'move', x: 0.5, y: 0.5 },
      { _tag: 'pointer', action: 'end', x: 1, y: 1 },
      { _tag: 'pointer', action: 'begin', x: 0, y: 0 },
    ])
  })

  it('ignores a second pointer, ends at the last point on lost capture, and reports orientation changes on the source', async () => {
    const harness = setup({ withCallbacks: true })
    const stream = await startStream(harness)
    await presentH264(harness)
    harness.surface.rectValue = { left: 0, top: 0, width: 100, height: 100 }
    expect(harness.runtime.pointerDown({ pointerId: 4, button: 0, clientX: 25, clientY: 75, pointerType: 'touch' })).toBe(true)
    expect(harness.runtime.pointerDown({ pointerId: 5, button: 0, clientX: 50, clientY: 50, pointerType: 'touch' })).toBe(false)
    expect(harness.runtime.pointerMove({ pointerId: 4, clientX: 25, clientY: 75 })).toBe(true)
    expect(harness.runtime.lostPointerCapture({ pointerId: 4 })).toBe(true)
    expect(harness.runtime.pointerDown({ pointerId: 6, button: 1, clientX: 1, clientY: 1, pointerType: 'mouse' })).toBe(false)
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches[0]?.events).toEqual([
      { _tag: 'pointer', action: 'begin', x: 0.25, y: 0.75 },
      { _tag: 'pointer', action: 'move', x: 0.25, y: 0.75 },
      { _tag: 'pointer', action: 'end', x: 0.25, y: 0.75 },
    ])
    stream.queue.pushFrame(screenFrame({ orientation: 'landscape_left', quarterTurns: 1 }))
    await settle()
    expect(harness.sources.at(-1)).toEqual({ canvas: harness.canvas, stream: 'h264', orientation: 'landscape_left' })
  })
})

describe('live screen runtime: input batching, keyboard and paste', () => {
  it('batches input per animation frame with one batch in flight and splits batches at 64 events', async () => {
    const harness = setup()
    await startStream(harness)
    await presentH264(harness)
    harness.surface.rectValue = { left: 0, top: 0, width: 100, height: 100 }
    harness.rpc.autoAck = false
    harness.runtime.pointerDown({ pointerId: 1, button: 0, clientX: 10, clientY: 10, pointerType: 'mouse' })
    for (let index = 0; index < 70; index += 1) {
      harness.runtime.pointerMove({ pointerId: 1, clientX: index, clientY: index })
    }
    expect(harness.rpc.sentBatches).toHaveLength(0)
    harness.scheduler.frame()
    expect(harness.rpc.inputCalls).toHaveLength(1)
    expect(harness.rpc.inputCalls[0]?.batch.events).toHaveLength(64)
    expect(harness.rpc.inputCalls[0]?.batch.batchSeq).toBe(0)
    harness.runtime.pointerMove({ pointerId: 1, clientX: 90, clientY: 90 })
    harness.scheduler.frame()
    expect(harness.rpc.inputCalls).toHaveLength(1)
    harness.rpc.inputCalls[0]?.resolve({ batchSeq: 0 })
    await settle()
    harness.scheduler.frame()
    expect(harness.rpc.inputCalls).toHaveLength(2)
    expect(harness.rpc.inputCalls[1]?.batch.batchSeq).toBe(1)
    expect(harness.rpc.inputCalls[1]?.batch.events).toHaveLength(8)
    harness.rpc.inputCalls[1]?.resolve({ batchSeq: 1 })
    await settle()
  })

  it('maps keys and paste per platform, leaves browser chords alone, and ignores input while disconnected', async () => {
    const ios = setup()
    await startStream(ios)
    await presentH264(ios)
    expect(ios.runtime.keyDown(keyInput({ code: 'KeyK', key: 'k', meta: true }))).toEqual({ preventDefault: false })
    expect(ios.runtime.keyDown(keyInput({ code: 'KeyV', key: 'v', ctrl: true }))).toEqual({ preventDefault: false })
    expect(ios.runtime.keyDown(keyInput({ code: 'Tab', key: 'Tab' }))).toEqual({ preventDefault: true })
    expect(ios.runtime.keyDown(keyInput())).toEqual({ preventDefault: true })
    expect(ios.runtime.keyUp(keyInput())).toEqual({ preventDefault: true })
    ios.runtime.paste('hello')
    ios.scheduler.frame()
    await settle()
    expect(ios.rpc.sentBatches[0]?.events).toEqual([
      { _tag: 'key', action: 'down', code: 'Tab', key: 'Tab', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
      { _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
      { _tag: 'key', action: 'up', code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
    ])

    const android = setup({ platform: 'android' })
    await startStream(android)
    await presentH264(android)
    expect(android.runtime.keyDown(keyInput({ code: 'Escape', key: 'Escape' })).preventDefault).toBe(true)
    expect(android.runtime.keyDown(keyInput({ code: 'KeyB', key: 'b' })).preventDefault).toBe(true)
    expect(android.runtime.keyUp(keyInput({ code: 'KeyB', key: 'b' }))).toEqual({ preventDefault: false })
    android.runtime.paste('é'.repeat(151))
    android.scheduler.frame()
    await settle()
    const events = android.rpc.sentBatches[0]?.events ?? []
    expect(events[0]).toEqual({ _tag: 'button', button: 'back' })
    expect(events[1]).toEqual({ _tag: 'text', text: 'b' })
    expect(events[2]).toEqual({ _tag: 'text', text: 'é'.repeat(150) })
    expect(events[3]).toEqual({ _tag: 'text', text: 'é' })

    ios.runtime.blur()
    ios.scheduler.frame()
    await settle()
  })

  it('exposes the same key down/up, paste and blur operations on the input control', async () => {
    const harness = setup({ withCallbacks: true })
    await startStream(harness)
    await presentH264(harness)
    const control = harness.controls.at(-1)
    expect(control).toBeDefined()
    if (control === null || control === undefined) {
      return
    }
    expect(control.keyDown).toBeTypeOf('function')
    expect(control.keyDown(keyInput({ code: 'KeyK', key: 'k', meta: true }))).toEqual({ preventDefault: false })
    expect(control.keyDown(keyInput({ code: 'KeyV', key: 'v', ctrl: true }))).toEqual({ preventDefault: false })
    expect(control.keyDown(keyInput())).toEqual({ preventDefault: true })
    control.blur()
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches.at(-1)?.events).toEqual([
      { _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
      { _tag: 'key', action: 'up', code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
    ])
  })

  it('releases a held key once when the input control blur runs before dispose', async () => {
    const harness = setup({ withCallbacks: true })
    await startStream(harness)
    await presentH264(harness)
    const control = harness.controls.at(-1)
    if (control === null || control === undefined) {
      throw new Error('Expected the input control')
    }
    harness.runtime.keyDown(keyInput())
    harness.scheduler.frame()
    await settle()
    control.blur()
    harness.scheduler.frame()
    await settle()
    await harness.runtime.dispose()
    await settle()
    const up = harness.rpc.sentBatches.flatMap(batch => batch.events).filter(event => event._tag === 'key' && event.action === 'up')
    expect(up).toHaveLength(1)
  })

  it('releases pressed pointer and keys immediately on blur and dispose, and ignores input when screen input is unavailable', async () => {
    const harness = setup()
    await startStream(harness)
    await presentH264(harness)
    harness.surface.rectValue = { left: 0, top: 0, width: 100, height: 100 }
    harness.runtime.pointerDown({ pointerId: 1, button: 0, clientX: 20, clientY: 30, pointerType: 'mouse' })
    harness.runtime.keyDown(keyInput())
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches[0]?.events).toHaveLength(2)
    harness.runtime.blur()
    await settle()
    expect(harness.rpc.sentBatches.at(-1)?.events).toEqual([
      { _tag: 'pointer', action: 'end', x: 0.2, y: 0.3 },
      { _tag: 'key', action: 'up', code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
    ])

    harness.runtime.pointerDown({ pointerId: 2, button: 0, clientX: 20, clientY: 30, pointerType: 'mouse' })
    harness.scheduler.frame()
    await settle()
    await harness.runtime.dispose()
    expect(harness.surface.releases).toContain(2)
    expect(harness.rpc.sentBatches.at(-1)?.events).toEqual([{ _tag: 'pointer', action: 'end', x: 0.2, y: 0.3 }])

    const unavailable = setup()
    const unavailableStream = await startStream(unavailable)
    await presentH264(unavailable)
    unavailableStream.queue.pushFrame(screenFrame({ inputAvailable: false, inputUnavailableReason: 'Simulator input is unavailable' }))
    await settle()
    expect(unavailable.currentState()).toMatchObject({
      phase: 'streaming',
      inputConnected: false,
      inputPill: liveInputDisconnectedText('Simulator input is unavailable'),
    })
    expect(unavailable.runtime.pointerDown({ pointerId: 1, button: 0, clientX: 1, clientY: 1, pointerType: 'mouse' })).toBe(false)
    expect(unavailable.runtime.keyDown(keyInput())).toEqual({ preventDefault: false })
    unavailable.runtime.paste('ignored')
    unavailable.scheduler.frame()
    await settle()
    expect(unavailable.rpc.sentBatches).toEqual([])
    unavailableStream.queue.pushFrame(screenFrame({ inputAvailable: true }))
    await settle()
    expect(unavailable.currentState()).toMatchObject({ inputConnected: true, inputPill: null })
  })
  it('sends a meta-modified key as down and up at once and does not hold it', async () => {
    const harness = setup()
    await startStream(harness)
    await presentH264(harness)
    const before = harness.rpc.sentBatches.length
    expect(harness.runtime.keyDown(keyInput({ code: 'KeyR', key: 'r', meta: true }))).toEqual({ preventDefault: true })
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches).toHaveLength(before + 1)
    expect(harness.rpc.sentBatches.at(-1)?.events).toEqual([
      { _tag: 'key', action: 'down', code: 'KeyR', key: 'r', modifiers: { alt: false, ctrl: false, meta: true, shift: false } },
      { _tag: 'key', action: 'up', code: 'KeyR', key: 'r', modifiers: { alt: false, ctrl: false, meta: true, shift: false } },
    ])
    expect(harness.runtime.keyUp(keyInput({ code: 'KeyR', key: 'r', meta: true }))).toEqual({ preventDefault: true })
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches).toHaveLength(before + 1)
    harness.runtime.blur()
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches).toHaveLength(before + 1)
  })
  it('releases a held key whose key up reports Dead', async () => {
    const harness = setup()
    await startStream(harness)
    await presentH264(harness)
    const before = harness.rpc.sentBatches.length
    expect(harness.runtime.keyDown(keyInput({ code: 'KeyE', key: 'e' }))).toEqual({ preventDefault: true })
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches).toHaveLength(before + 1)
    expect(harness.runtime.keyUp(keyInput({ code: 'KeyE', key: 'Dead' }))).toEqual({ preventDefault: true })
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches).toHaveLength(before + 2)
    expect(harness.rpc.sentBatches.at(-1)?.events).toEqual([
      { _tag: 'key', action: 'up', code: 'KeyE', key: 'Dead', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
    ])
  })
})

describe('live screen runtime: ticket renewal, hidden pause and reconnection', () => {
  it('asks for the next ticket before the stream ends and hands a drag over without ending the finger', async () => {
    const harness = setup({ maxStreamMs: 1000 })
    const stream = await startStream(harness)
    await presentH264(harness)
    harness.surface.rectValue = { left: 0, top: 0, width: 100, height: 100 }
    harness.runtime.pointerDown({ pointerId: 1, button: 0, clientX: 10, clientY: 10, pointerType: 'touch' })
    harness.runtime.pointerMove({ pointerId: 1, clientX: 40, clientY: 40 })
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches[0]?.viewerId).toBe('viewer-1')
    expect(harness.rpc.sentBatches[0]?.events.at(-1)).toEqual({ _tag: 'pointer', action: 'move', x: 0.4, y: 0.4 })

    harness.scheduler.advance(liveRenewalDelay(1000))
    await settle()
    expect(harness.scheduler.now()).toBe(750)
    expect(harness.rpc.ticketRequests).toHaveLength(2)
    expect(harness.rpc.streams).toHaveLength(2)
    expect(harness.rpc.streams[0]?.signal.aborted).toBe(false)
    const nextStream = harness.rpc.streams[1]!
    nextStream.queue.pushFrame(screenFrame())
    nextStream.queue.pushFrame(decoderFrame())
    nextStream.queue.pushFrame(keyFrame())
    await settle()
    const nextDecoder = harness.decoders.decoders.at(-1)!
    nextDecoder.handlers.output(harness.decoders.nextDecoded().frame)
    await settle()
    expect(harness.rpc.streams[0]?.signal.aborted).toBe(true)
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true })
    harness.runtime.pointerMove({ pointerId: 1, clientX: 70, clientY: 70 })
    harness.scheduler.frame()
    await settle()
    const afterChange = harness.rpc.sentBatches.slice(1)
    const rebegin = afterChange.find(batch => batch.viewerId === 'viewer-2')
    expect(rebegin).toBeDefined()
    expect(rebegin?.events[0]).toEqual({ _tag: 'pointer', action: 'begin', x: 0.4, y: 0.4 })
    const allHandoverEvents = afterChange.flatMap(batch => batch.events)
    expect(allHandoverEvents.some(event => event._tag === 'pointer' && event.action === 'end')).toBe(false)
    expect(afterChange.at(-1)?.events.at(-1)).toEqual({ _tag: 'pointer', action: 'move', x: 0.7, y: 0.7 })
    harness.runtime.pointerUp({ pointerId: 1, clientX: 70, clientY: 70 })
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches.at(-1)?.events).toEqual([{ _tag: 'pointer', action: 'end', x: 0.7, y: 0.7 }])
    expect(harness.rpc.sentBatches.at(-1)?.viewerId).toBe('viewer-2')
    expect(stream.queue).toBeDefined()
  })

  it('pauses when hidden, releases held input, stops streams and resumes with a fresh ticket', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    await presentH264(harness)
    harness.surface.rectValue = { left: 0, top: 0, width: 100, height: 100 }
    harness.runtime.pointerDown({ pointerId: 1, button: 0, clientX: 10, clientY: 10, pointerType: 'touch' })
    harness.scheduler.frame()
    await settle()
    const timersBefore = harness.scheduler.timers.size
    harness.runtime.setVisible(false)
    await settle()
    expect(harness.rpc.streams[0]?.signal.aborted).toBe(true)
    expect(harness.currentState()).toMatchObject({ phase: 'connecting', hasPicture: true, inputConnected: false })
    expect(harness.sources.at(-1)).not.toBeNull()
    expect(harness.scheduler.timers.size).toBe(0)
    expect(timersBefore).toBeGreaterThan(0)
    harness.runtime.setViewport(400, 800)
    harness.runtime.pointerDown({ pointerId: 2, button: 0, clientX: 10, clientY: 10, pointerType: 'touch' })
    harness.runtime.setVisible(true)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(2)
    expect(harness.rpc.streams).toHaveLength(2)
    expect(harness.currentState().phase).toBe('connecting')
    expect(harness.currentState().hasPicture).toBe(true)
    harness.scheduler.advance(LIVE_WAITING_PILL_DELAY_MS)
    expect(harness.currentState().waitingPill).toBe(LIVE_WAITING_TEXT)
    const resumed = harness.rpc.streams[1]!
    resumed.queue.pushFrame(screenFrame())
    resumed.queue.pushFrame(decoderFrame())
    resumed.queue.pushFrame(keyFrame())
    await settle()
    const decoder = harness.decoders.decoders.at(-1)!
    decoder.handlers.output(harness.decoders.nextDecoded().frame)
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', waitingPill: null })
    expect(stream.queue).toBeDefined()
  })

  it('keeps the retained picture and pill while reconnecting, retries after a second and fails without a first picture', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    await presentH264(harness)
    stream.queue.fail(new Error('network lost'))
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'connecting', hasPicture: true, retryDetail: LIVE_RETRY_CONNECTION_FAILED })
    expect(harness.currentState().waitingPill).toBeNull()
    harness.scheduler.advance(LIVE_WAITING_PILL_DELAY_MS)
    expect(harness.currentState().waitingPill).toBe(LIVE_WAITING_TEXT)
    harness.scheduler.advance(LIVE_RETRY_DELAY_MS)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(2)
    const retry = harness.rpc.streams[1]!
    retry.queue.pushFrame(screenFrame())
    retry.queue.pushFrame(decoderFrame())
    retry.queue.pushFrame(keyFrame())
    await settle()
    harness.decoders.decoders.at(-1)?.handlers.output(harness.decoders.nextDecoded().frame)
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true, waitingPill: null, inputConnected: true })

    const noPicture = setup()
    await startStream(noPicture)
    noPicture.scheduler.advance(LIVE_FIRST_PICTURE_TIMEOUT_MS)
    await settle()
    expect(noPicture.currentState()).toMatchObject({ phase: 'error', hasPicture: false, error: LIVE_ERROR_NO_VIDEO })
    expect(noPicture.sources).toEqual([])
  })

  it('allows 30 seconds for the first picture of a cold start', async () => {
    const harness = setup()
    await startStream(harness)
    harness.scheduler.advance(20_000)
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'connecting', error: null })
    harness.scheduler.advance(5000)
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'connecting', error: null })
    harness.scheduler.advance(5000)
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'error', error: LIVE_ERROR_NO_VIDEO })
  })

  it('keeps a cold still on screen without timing out and shows lease and device-gone errors', async () => {
    const cold = setup()
    const coldStream = await startStream(cold)
    coldStream.queue.pushFrame(screenFrame())
    coldStream.queue.pushFrame(jpegFrame())
    await settle()
    cold.decoders.resolveJpeg()
    await settle()
    cold.scheduler.advance(LIVE_FIRST_PICTURE_TIMEOUT_MS + 20_000)
    expect(cold.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true, error: null })

    const ended = setup()
    const endedStream = await startStream(ended)
    await presentH264(ended)
    endedStream.queue.pushFrame(endFrame('device-closed'))
    await settle()
    expect(ended.currentState()).toMatchObject({ phase: 'error', hasPicture: false, error: liveLeaseEndedText('device-closed') })

    const gone = setup()
    gone.rpc.ticketBehavior = () => Promise.reject(Object.assign(new Error('not open'), { _tag: 'DeviceNotOpen' }))
    gone.runtime.start()
    await settle()
    expect(gone.currentState()).toMatchObject({ phase: 'error', hasPicture: false, error: LIVE_ERROR_DEVICE_GONE })

    const off = setup()
    off.rpc.ticketBehavior = () => Promise.reject(Object.assign(new Error('off'), { _tag: 'DevicesOff' }))
    off.runtime.start()
    await settle()
    expect(off.currentState()).toMatchObject({ phase: 'error', error: LIVE_STREAM_FAILED_TEXT })
  })

  it('reconnects on stream-failed and unknown end frames with a growing delay, and immediately on max-lifetime without showing anything', async () => {
    const harness = setup()
    const stream = await startStream(harness)
    await presentH264(harness)
    stream.queue.pushFrame(endFrame('stream-failed'))
    await settle()
    expect(harness.currentState()).toMatchObject({
      phase: 'connecting',
      hasPicture: true,
      retryDetail: LIVE_RETRY_CONNECTION_FAILED,
    })
    harness.scheduler.advance(999)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(1)
    harness.scheduler.advance(1)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(2)
    expect(harness.rpc.streams).toHaveLength(2)
    const second = harness.rpc.streams[1]!
    second.queue.fail(new Error('still failing'))
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'connecting', retryDetail: LIVE_RETRY_CONNECTION_FAILED })
    harness.scheduler.advance(1999)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(2)
    harness.scheduler.advance(1)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(3)

    const immediate = setup()
    const first = await startStream(immediate)
    await presentH264(immediate)
    first.queue.pushFrame(endFrame('max-lifetime'))
    await settle()
    expect(immediate.rpc.ticketRequests).toHaveLength(2)
    expect(immediate.rpc.streams).toHaveLength(2)
    expect(immediate.currentState()).toMatchObject({
      phase: 'streaming',
      hasPicture: true,
      waitingPill: null,
      retryDetail: null,
      error: null,
    })
    expect(immediate.surface.clears).toBe(0)
    const replacement = immediate.rpc.streams[1]!
    replacement.queue.pushFrame(screenFrame())
    replacement.queue.pushFrame(decoderFrame())
    replacement.queue.pushFrame(keyFrame())
    await settle()
    immediate.decoders.decoders.at(-1)?.handlers.output(immediate.decoders.nextDecoded().frame)
    await settle()
    expect(immediate.currentState()).toMatchObject({ phase: 'streaming', inputConnected: true })

    const unknown = setup()
    const mysteryStream = await startStream(unknown)
    await presentH264(unknown)
    mysteryStream.queue.pushFrame(endFrame('mystery'))
    await settle()
    expect(unknown.currentState()).toMatchObject({ phase: 'connecting', retryDetail: LIVE_RETRY_CONNECTION_FAILED })

    const off = setup()
    const offStream = await startStream(off)
    await presentH264(off)
    offStream.queue.pushFrame(endFrame('devices-off'))
    await settle()
    expect(off.currentState()).toMatchObject({
      phase: 'error',
      hasPicture: false,
      error: liveLeaseEndedText('devices-off'),
    })
    off.scheduler.advance(20_000)
    await settle()
    expect(off.rpc.ticketRequests).toHaveLength(1)
  })

  it('flushes pending input after promoting a connection that closed its in-flight batch', async () => {
    const harness = setup({ maxStreamMs: 1000 })
    await startStream(harness)
    await presentH264(harness)
    harness.rpc.autoAck = false
    harness.surface.rectValue = { left: 0, top: 0, width: 100, height: 100 }
    harness.runtime.pointerDown({ pointerId: 1, button: 0, clientX: 10, clientY: 10, pointerType: 'touch' })
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.inputCalls).toHaveLength(1)
    harness.runtime.pointerUp({ pointerId: 1, clientX: 10, clientY: 10 })
    harness.scheduler.advance(liveRenewalDelay(1000))
    await settle()
    const nextStream = harness.rpc.streams[1]!
    nextStream.queue.pushFrame(screenFrame())
    nextStream.queue.pushFrame(decoderFrame())
    nextStream.queue.pushFrame(keyFrame())
    await settle()
    const nextDecoder = harness.decoders.decoders.at(-1)!
    nextDecoder.handlers.output(harness.decoders.nextDecoded().frame)
    await settle()
    expect(harness.rpc.inputCalls).toHaveLength(1)
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.inputCalls).toHaveLength(2)
    expect(harness.rpc.inputCalls[1]?.batch.viewerId).toBe('viewer-2')
    expect(harness.rpc.inputCalls[1]?.batch.events).toEqual([{ _tag: 'pointer', action: 'end', x: 0.1, y: 0.1 }])
  })

  it('keeps the old stream open until the held re-begin batch is answered and closes it after two seconds otherwise', async () => {
    const harness = setup({ maxStreamMs: 1000 })
    const stream = await startStream(harness)
    await presentH264(harness)
    harness.surface.rectValue = { left: 0, top: 0, width: 100, height: 100 }
    harness.runtime.pointerDown({ pointerId: 1, button: 0, clientX: 10, clientY: 10, pointerType: 'touch' })
    harness.runtime.pointerMove({ pointerId: 1, clientX: 40, clientY: 40 })
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches.at(-1)?.viewerId).toBe('viewer-1')

    harness.rpc.autoAck = false
    harness.scheduler.advance(750)
    await settle()
    const nextStream = harness.rpc.streams[1]!
    nextStream.queue.pushFrame(screenFrame())
    nextStream.queue.pushFrame(decoderFrame())
    nextStream.queue.pushFrame(keyFrame())
    await settle()
    const nextDecoder = harness.decoders.decoders.at(-1)!
    nextDecoder.handlers.output(harness.decoders.nextDecoded().frame)
    await settle()
    expect(stream.signal.aborted).toBe(false)
    expect(harness.rpc.inputCalls).toHaveLength(2)
    const rebegin = harness.rpc.inputCalls[1]!
    expect(rebegin.batch.viewerId).toBe('viewer-2')
    expect(rebegin.batch.events[0]).toEqual({ _tag: 'pointer', action: 'begin', x: 0.4, y: 0.4 })
    rebegin.resolve({ batchSeq: rebegin.batch.batchSeq })
    await settle()
    expect(stream.signal.aborted).toBe(true)

    const late = setup({ maxStreamMs: 1000 })
    const oldStream = await startStream(late)
    await presentH264(late)
    late.surface.rectValue = { left: 0, top: 0, width: 100, height: 100 }
    late.runtime.pointerDown({ pointerId: 1, button: 0, clientX: 10, clientY: 10, pointerType: 'touch' })
    late.scheduler.frame()
    await settle()
    late.rpc.autoAck = false
    late.scheduler.advance(750)
    await settle()
    const lateNext = late.rpc.streams[1]!
    lateNext.queue.pushFrame(screenFrame())
    lateNext.queue.pushFrame(decoderFrame())
    lateNext.queue.pushFrame(keyFrame())
    await settle()
    late.decoders.decoders.at(-1)?.handlers.output(late.decoders.nextDecoded().frame)
    await settle()
    expect(late.rpc.inputCalls).toHaveLength(2)
    expect(oldStream.signal.aborted).toBe(false)
    late.scheduler.advance(1999)
    await settle()
    expect(oldStream.signal.aborted).toBe(false)
    late.scheduler.advance(1)
    await settle()
    expect(oldStream.signal.aborted).toBe(true)
  })

  it('retries a replacement ticket after input refusal even while the normal renewal timer is pending', async () => {
    const harness = setup()
    await startStream(harness)
    await presentH264(harness)
    harness.rpc.autoAck = false
    harness.surface.rectValue = { left: 0, top: 0, width: 100, height: 100 }
    harness.runtime.pointerDown({ pointerId: 1, button: 0, clientX: 10, clientY: 10, pointerType: 'touch' })
    harness.scheduler.frame()
    expect(harness.rpc.inputCalls).toHaveLength(1)

    let failNext = true
    harness.rpc.ticketBehavior = request => {
      if (failNext) {
        failNext = false
        return Promise.reject(Object.assign(new Error('busy'), { _tag: 'Disconnected' }))
      }
      const index = harness.rpc.ticketRequests.length
      return Promise.resolve({
        ticket: `retry-ticket-${index}`,
        viewerId: `retry-viewer-${index}`,
        expiresAt: harness.scheduler.now() + 10_000,
        maxStreamMs: 60_000,
        media: request.media,
      })
    }
    harness.rpc.inputCalls[0]?.reject(Object.assign(new Error('ended'), { _tag: 'LiveInputRefused', reason: 'viewer-ended' }))
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(2)
    expect(harness.rpc.streams).toHaveLength(1)
    expect(harness.currentState().inputPill).toBe(liveInputDisconnectedText(null))

    harness.scheduler.advance(999)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(2)
    harness.scheduler.advance(1)
    await settle()
    expect(harness.rpc.ticketRequests).toHaveLength(3)
  })

  it('restarts from the error screen and fetches a fresh ticket', async () => {
    const harness = setup()
    const first = await startStream(harness)
    first.queue.fail(new Error('down'))
    await settle()
    harness.scheduler.advance(LIVE_FIRST_PICTURE_TIMEOUT_MS)
    await settle()
    expect(harness.currentState().phase).toBe('error')
    harness.runtime.reconnect()
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'connecting', hasPicture: false, error: null })
    expect(harness.rpc.ticketRequests).toHaveLength(3)
    const second = harness.rpc.streams.at(-1)!
    second.queue.pushFrame(screenFrame())
    second.queue.pushFrame(decoderFrame())
    second.queue.pushFrame(keyFrame())
    await settle()
    harness.decoders.decoders.at(-1)?.handlers.output(harness.decoders.nextDecoded().frame)
    await settle()
    expect(harness.currentState()).toMatchObject({ phase: 'streaming', hasPicture: true, error: null })
  })

  it('shows input disconnected and renews when an input batch is refused, and drops late input for an old viewer', async () => {
    const harness = setup()
    await startStream(harness)
    await presentH264(harness)
    harness.rpc.autoAck = false
    harness.surface.rectValue = { left: 0, top: 0, width: 100, height: 100 }
    harness.runtime.pointerDown({ pointerId: 1, button: 0, clientX: 10, clientY: 10, pointerType: 'touch' })
    harness.scheduler.frame()
    expect(harness.rpc.inputCalls).toHaveLength(1)
    harness.rpc.inputCalls[0]?.reject({ _tag: 'LiveInputRefused', reason: 'viewer-ended', message: 'ended' })
    await settle()
    expect(harness.currentState()).toMatchObject({ inputConnected: false, inputPill: liveInputDisconnectedText(null), phase: 'streaming' })
    expect(harness.rpc.ticketRequests).toHaveLength(2)
    harness.rpc.autoAck = true
    const next = harness.rpc.streams[1]!
    next.queue.pushFrame(screenFrame())
    next.queue.pushFrame(decoderFrame())
    next.queue.pushFrame(keyFrame())
    await settle()
    harness.decoders.decoders.at(-1)?.handlers.output(harness.decoders.nextDecoded().frame)
    await settle()
    expect(harness.currentState()).toMatchObject({ inputConnected: true, inputPill: null, phase: 'streaming' })
  })

  it('sends button, rotate and normalised touch batches through the same input path', async () => {
    const harness = setup({ withCallbacks: true })
    await startStream(harness)
    await presentH264(harness)
    const control = harness.controls[0]!
    control.sendButton('home')
    control.rotate()
    control.sendTouch([
      { _tag: 'pointer', action: 'begin', x: 1.4, y: -0.2 },
      { _tag: 'pointer', action: 'end', x: 0.5, y: 0.5 },
    ])
    harness.scheduler.frame()
    await settle()
    expect(harness.rpc.sentBatches[0]?.events).toEqual([
      { _tag: 'button', button: 'home' },
      { _tag: 'rotate' },
      { _tag: 'pointer', action: 'begin', x: 1, y: 0 },
      { _tag: 'pointer', action: 'end', x: 0.5, y: 0.5 },
    ])
    expect(harness.runtime.sendTouch).toBeTypeOf('function')
  })
})
