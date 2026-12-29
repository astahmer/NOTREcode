import { Match } from 'effect'
import { liveInputEventSupportedOn, releaseLiveViewerInput } from '../../domain/device-input.ts'
import type { LiveInputAck, LiveInputBatch, LiveInputEvent, KeyModifiers, LiveKeyPress, LiveViewerInputState } from '../../domain/device-input.ts'
import {
  LIVE_DECODE_MAX_QUEUED_FRAMES,
  LIVE_FIRST_PICTURE_TIMEOUT_MS,
  LIVE_KEY_WAIT_MS,
  LIVE_INPUT_BATCH_EVENTS,
  LIVE_RETIRE_TIMEOUT_MS,
  LIVE_RETRY_DELAY_MAX_MS,
  LIVE_RETRY_DELAY_MS,
  LIVE_WAITING_PILL_DELAY_MS,
  liveRenewalDelay,
  rebeginLiveViewerInput,
} from '../../domain/device-live-control.ts'
import {
  LIVE_ERROR_COULD_NOT_DISPLAY,
  LIVE_ERROR_COULD_NOT_RECEIVE,
  LIVE_ERROR_DEVICE_GONE,
  LIVE_ERROR_NO_VIDEO,
  LIVE_RETRY_CONNECTION_FAILED,
  LIVE_RETRY_DECODER_RESTARTED,
  LIVE_RETRY_STOPPED_RECEIVING,
  LIVE_STREAM_FAILED_TEXT,
  LIVE_WAITING_TEXT,
  liveDecoderMessageText,
  liveInputDisconnectedText,
  liveLeaseEndedText,
} from '../../domain/device-live-copy.ts'
import { liveDisplayLayout, livePointerNormalised } from '../../domain/device-live-display.ts'
import type { LiveDisplayLayout } from '../../domain/device-live-display.ts'
import { liveKeyDownDecision, liveKeyUpDecision, livePasteEvents } from '../../domain/device-live-keyboard.ts'
import type { LiveKeyDecision, LiveKeyInput } from '../../domain/device-live-keyboard.ts'
import { decodeLiveFrameChunk } from '../../domain/device-live.ts'
import type { LiveDecoderInfo, LiveFrame, LiveMedia, LiveScreenInfo, LiveTicket, LiveTicketRequest } from '../../domain/device-live.ts'
import { asDeviceId } from '../../domain/device-values.ts'
import type { DeviceOrientation, DevicePlatform } from '../../domain/device-values.ts'
import type { LiveKeyboardControl } from './live-keyboard.ts'
import type { LiveScreenState } from './live-screen-state.ts'
import { initialLiveScreenState } from './live-screen-state.ts'

export interface LivePictureSource {
  readonly canvas: HTMLCanvasElement
  readonly stream: LiveMedia
  readonly orientation: DeviceOrientation
}

export interface LiveScreenInputControl extends LiveKeyboardControl {
  readonly sendTouch: (events: ReadonlyArray<LiveInputEvent>) => void
  readonly sendButton: (button: 'home' | 'back' | 'recents' | 'power') => void
  readonly rotate: () => void
  readonly reconnect: () => void
}

interface LiveScreenRect {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

export interface LiveScreenSurface {
  readonly rect: () => LiveScreenRect
  readonly focus: () => void
  readonly setPointerCapture: (pointerId: number) => void
  readonly releasePointerCapture: (pointerId: number) => void
  readonly clear: () => void
  readonly drawRaw: (image: CanvasImageSource, width: number, height: number) => void
  readonly applyLayout: (layout: LiveDisplayLayout) => void
}

export interface LiveScreenScheduler {
  readonly now: () => number
  readonly setTimeout: (callback: () => void, milliseconds: number) => number
  readonly clearTimeout: (handle: number) => void
  readonly requestAnimationFrame: (callback: () => void) => number
  readonly cancelAnimationFrame: (handle: number) => void
}

export interface LiveDecoderFrame {
  readonly image: CanvasImageSource
  readonly width: number
  readonly height: number
  readonly close: () => void
}

export interface LiveVideoDecoder {
  readonly state: 'unconfigured' | 'configured' | 'closed'
  readonly decodeQueueSize: number
  readonly configure: (codec: string, description: Uint8Array | null) => void
  readonly decode: (type: 'key' | 'delta', timestamp: number, data: Uint8Array) => void
  readonly reset?: () => void
  readonly close: () => void
}

export interface LiveDecoderFactory {
  readonly available: boolean
  readonly create: (handlers: { readonly output: (frame: LiveDecoderFrame) => void; readonly error: (error: unknown) => void }) => LiveVideoDecoder
  readonly decodeJpeg: (payload: Uint8Array) => Promise<LiveDecoderFrame>
}

export interface LiveScreenRpc {
  readonly requestTicket: (input: LiveTicketRequest) => Promise<LiveTicket>
  readonly sendInput: (input: LiveInputBatch) => Promise<LiveInputAck>
  readonly openStream: (ticket: string, signal: AbortSignal) => Promise<AsyncIterable<Uint8Array>>
}

export interface LiveScreenRuntimeOptions {
  readonly threadId: string
  readonly deviceId: string
  readonly platform: DevicePlatform
  readonly canvas: HTMLCanvasElement
  readonly surface: LiveScreenSurface
  readonly rpc: LiveScreenRpc
  readonly decoder: LiveDecoderFactory
  readonly scheduler: LiveScreenScheduler
  readonly onState: (state: LiveScreenState) => void
  readonly onPictureSource?: ((source: LivePictureSource | null) => void) | null
  readonly onInputControl?: ((control: LiveScreenInputControl | null) => void) | null
}

export interface LiveScreenRuntimeUpdate {
  readonly threadId?: string
  readonly deviceId?: string
  readonly platform?: DevicePlatform
  readonly generation?: number
  readonly onPictureSource?: ((source: LivePictureSource | null) => void) | null
  readonly onInputControl?: ((control: LiveScreenInputControl | null) => void) | null
}

interface Connection {
  readonly id: number
  readonly ticket: LiveTicket
  readonly media: LiveMedia
  readonly abort: AbortController
  readonly startedAt: number
  screen: LiveScreenInfo | null
  decoder: LiveVideoDecoder | null
  decoderInfo: LiveDecoderInfo | null
  decoderDescription: Uint8Array | null
  decoderGeneration: number
  needKey: boolean
  closed: boolean
  ended: boolean
  retired: boolean
  h264Drawn: boolean
  nextTimestamp: number
  pendingBytes: Uint8Array
  pendingJpeg: Uint8Array | null
  jpegInFlight: boolean
  keyWaitTimer: number | null
  keyWaitFallback: (() => void) | null
}

interface RetiringConnection {
  readonly connection: Connection
  batchSeq: number | null
  timer: number
}

interface ActivePointer {
  readonly pointerId: number
  readonly x: number
  readonly y: number
  readonly pointerType: string
}

const errorTagOf = (error: unknown): string | null =>
  typeof error === 'object' && error !== null && '_tag' in error && typeof error._tag === 'string' ? error._tag : null

const errorReasonOf = (error: unknown): string | null =>
  typeof error === 'object' && error !== null && 'reason' in error && typeof error.reason === 'string' ? error.reason : null

const errorMessageOf = (error: unknown): string => (error instanceof Error ? error.message : typeof error === 'string' ? error : '')

const quietly = (action: () => void): void => {
  try {
    action()
  } catch {
    return
  }
}

const sameState = (left: LiveScreenState, right: LiveScreenState): boolean =>
  left.phase === right.phase &&
  left.hasPicture === right.hasPicture &&
  left.error === right.error &&
  left.retryDetail === right.retryDetail &&
  left.waitingPill === right.waitingPill &&
  left.inputPill === right.inputPill &&
  left.inputConnected === right.inputConnected &&
  left.orientation === right.orientation &&
  left.media === right.media

const modifiersOf = (event: LiveKeyInput): KeyModifiers => ({
  alt: event.alt,
  ctrl: event.ctrl,
  meta: event.meta,
  shift: event.shift,
})

const decodeBase64 = (value: string): Uint8Array => {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

export const createLiveScreenRuntime = (initial: LiveScreenRuntimeOptions) => {
  const scheduler = initial.scheduler
  const canvas = initial.canvas
  const surface = initial.surface
  const rpc = initial.rpc
  const decoderFactory = initial.decoder
  let threadId = initial.threadId
  let deviceId = initial.deviceId
  let platform = initial.platform
  let generation = 0
  const onState = initial.onState
  let onPictureSource = initial.onPictureSource ?? null
  let onInputControl = initial.onInputControl ?? null

  let disposed = false
  let started = false
  let visible = true
  let epoch = 0
  let nextConnectionId = 0
  let nextConnectionTicketCall = 0
  let viewportWidth = 0
  let viewportHeight = 0
  let preferredJpeg = !decoderFactory.available

  let phase: LiveScreenState['phase'] = 'connecting'
  let hasPicture = false
  let errorMessage: string | null = null
  let retryDetail: string | null = null
  let waitingPill: string | null = null
  let inputLost = false
  let displayScreen: LiveScreenInfo | null = null
  let orientation: DeviceOrientation | null = null
  let media: LiveMedia | null = null

  let activeConnection: Connection | null = null
  let nextConnection: Connection | null = null
  let retiringConnections: Array<RetiringConnection> = []
  let activeTicketCall = 0
  let nextTicketCall = 0
  let renewalTimer: number | null = null
  let retryTimer: number | null = null
  let waitingTimer: number | null = null
  let firstPictureTimer: number | null = null
  let animationFrame: number | null = null

  let activePointer: ActivePointer | null = null
  let pressedKeys: ReadonlyArray<LiveKeyPress> = []
  let pendingEvents: Array<LiveInputEvent> = []
  let nextBatchSeq = 0
  let retryDelayMs = LIVE_RETRY_DELAY_MS
  let inFlightBatch: { readonly batchSeq: number; readonly connection: Connection } | null = null
  let immediateFlush = false
  let drainWaiters: Array<() => void> = []
  let sourceReported: { readonly stream: LiveMedia; readonly orientation: DeviceOrientation } | null = null

  const stateSnapshot = (): LiveScreenState => {
    const inputConnected =
      !disposed &&
      visible &&
      phase !== 'error' &&
      activeConnection !== null &&
      !activeConnection.ended &&
      !inputLost &&
      activeConnection.screen?.inputAvailable === true
    const inputUnavailablePill =
      phase !== 'error' &&
      activeConnection !== null &&
      !activeConnection.ended &&
      activeConnection.screen !== null &&
      !activeConnection.screen.inputAvailable &&
      (phase === 'streaming' || hasPicture)
        ? liveInputDisconnectedText(activeConnection.screen.inputUnavailableReason)
        : null
    const inputPill = inputLost && activeConnection !== null && !activeConnection.ended ? liveInputDisconnectedText(null) : inputUnavailablePill
    return {
      phase,
      hasPicture,
      error: errorMessage,
      retryDetail,
      waitingPill,
      inputPill,
      inputConnected,
      orientation,
      media,
    }
  }

  let lastState = initialLiveScreenState
  const publish = (): void => {
    const next = stateSnapshot()
    if (sameState(next, lastState)) {
      return
    }
    lastState = next
    onState(next)
  }

  const notifyPictureSource = (): void => {
    if (onPictureSource === null) {
      sourceReported = null
      return
    }
    if (!hasPicture || phase === 'error' || disposed) {
      if (sourceReported !== null) {
        sourceReported = null
        onPictureSource(null)
      }
      return
    }
    const currentMedia = media ?? 'h264'
    const currentOrientation = orientation ?? 'portrait'
    if (sourceReported !== null && sourceReported.stream === currentMedia && sourceReported.orientation === currentOrientation) {
      return
    }
    sourceReported = { stream: currentMedia, orientation: currentOrientation }
    onPictureSource({ canvas, stream: currentMedia, orientation: currentOrientation })
  }

  const clearTimer = (handle: number | null): null => {
    if (handle !== null) {
      scheduler.clearTimeout(handle)
    }
    return null
  }

  const clearWaitingTimer = (): void => {
    waitingTimer = clearTimer(waitingTimer)
  }

  const cancelAnimationFrame = (): void => {
    if (animationFrame !== null) {
      scheduler.cancelAnimationFrame(animationFrame)
      animationFrame = null
    }
  }

  const clearAllTimers = (): void => {
    renewalTimer = clearTimer(renewalTimer)
    retryTimer = clearTimer(retryTimer)
    waitingTimer = clearTimer(waitingTimer)
    firstPictureTimer = clearTimer(firstPictureTimer)
    cancelAnimationFrame()
  }

  const clearKeyWait = (connection: Connection): void => {
    if (connection.keyWaitTimer !== null) {
      scheduler.clearTimeout(connection.keyWaitTimer)
      connection.keyWaitTimer = null
    }
    connection.keyWaitFallback = null
  }

  const startKeyWait = (connection: Connection, fallback: () => void): void => {
    if (
      disposed ||
      !visible ||
      phase === 'error' ||
      connection.closed ||
      connection.retired ||
      connection.ended ||
      connection !== activeConnection ||
      connection.media !== 'h264' ||
      !connection.h264Drawn
    ) {
      return
    }
    connection.needKey = true
    connection.keyWaitFallback = fallback
    if (connection.keyWaitTimer !== null) {
      return
    }
    connection.keyWaitTimer = scheduler.setTimeout(() => {
      connection.keyWaitTimer = null
      const run = connection.keyWaitFallback
      connection.keyWaitFallback = null
      if (
        run === null ||
        disposed ||
        !visible ||
        phase === 'error' ||
        connection.closed ||
        connection.retired ||
        connection.ended ||
        connection !== activeConnection ||
        !connection.needKey
      ) {
        return
      }
      run()
    }, LIVE_KEY_WAIT_MS)
  }

  const closeConnection = (connection: Connection): void => {
    if (connection.closed) {
      return
    }
    connection.closed = true
    clearKeyWait(connection)
    connection.decoderGeneration += 1
    const decoder = connection.decoder
    connection.decoder = null
    if (decoder !== null) {
      quietly(() => decoder.close())
    }
    connection.pendingJpeg = null
    quietly(() => connection.abort.abort())
    if (inFlightBatch !== null && inFlightBatch.connection === connection) {
      inFlightBatch = null
      immediateFlush = false
      notifyDrained()
    }
  }

  const closeRetiring = (entry: RetiringConnection): void => {
    const index = retiringConnections.indexOf(entry)
    if (index === -1) {
      return
    }
    retiringConnections.splice(index, 1)
    scheduler.clearTimeout(entry.timer)
    closeConnection(entry.connection)
  }

  const clearRetiring = (): void => {
    for (const entry of retiringConnections) {
      scheduler.clearTimeout(entry.timer)
      closeConnection(entry.connection)
    }
    retiringConnections = []
  }

  const acknowledgeBatch = (batchSeq: number): void => {
    const answered = retiringConnections.filter(entry => entry.batchSeq === batchSeq)
    for (const entry of answered) {
      closeRetiring(entry)
    }
  }

  const closeAllConnections = (): void => {
    clearRetiring()
    if (activeConnection !== null) {
      closeConnection(activeConnection)
    }
    if (nextConnection !== null) {
      closeConnection(nextConnection)
    }
    activeConnection = null
    nextConnection = null
    activeTicketCall = 0
    nextTicketCall = 0
  }

  const notifyDrained = (): void => {
    if (inFlightBatch !== null || pendingEvents.length > 0) {
      return
    }
    for (const resolve of drainWaiters.splice(0)) {
      resolve()
    }
  }

  const waitForInputDrain = (): Promise<void> => {
    if (inFlightBatch === null && pendingEvents.length === 0) {
      return Promise.resolve()
    }
    return new Promise(resolve => {
      drainWaiters.push(resolve)
    })
  }

  const clearPressedLocal = (): void => {
    if (activePointer !== null) {
      const pointerId = activePointer.pointerId
      quietly(() => surface.releasePointerCapture(pointerId))
    }
    activePointer = null
    pressedKeys = []
  }

  const applyLayout = (): void => {
    if (viewportWidth <= 0 || viewportHeight <= 0) {
      return
    }
    surface.applyLayout(liveDisplayLayout(viewportWidth, viewportHeight, platform, displayScreen))
  }

  const resetWaitingPill = (): void => {
    clearWaitingTimer()
    waitingPill = null
  }

  const scheduleWaitingPill = (): void => {
    clearWaitingTimer()
    waitingPill = null
    if (!hasPicture || !visible || disposed || phase === 'error') {
      publish()
      return
    }
    waitingTimer = scheduler.setTimeout(() => {
      waitingTimer = null
      if (phase === 'connecting' && hasPicture && visible && !disposed) {
        waitingPill = LIVE_WAITING_TEXT
        publish()
      }
    }, LIVE_WAITING_PILL_DELAY_MS)
    publish()
  }

  const setWaitingPhase = (detail: string | null): void => {
    phase = 'connecting'
    errorMessage = null
    retryDetail = detail
    scheduleWaitingPill()
  }

  const clearFirstPictureTimeout = (): void => {
    firstPictureTimer = clearTimer(firstPictureTimer)
  }

  const scheduleFirstPictureTimeout = (): void => {
    clearFirstPictureTimeout()
    if (hasPicture || !visible || disposed || phase === 'error') {
      return
    }
    firstPictureTimer = scheduler.setTimeout(() => {
      firstPictureTimer = null
      if (!hasPicture && visible && !disposed && phase !== 'error') {
        failFatal(LIVE_ERROR_NO_VIDEO)
      }
    }, LIVE_FIRST_PICTURE_TIMEOUT_MS)
  }

  const clearInputQueue = (): void => {
    pendingEvents = []
    immediateFlush = false
    cancelAnimationFrame()
    if (inFlightBatch !== null) {
      inFlightBatch = null
    }
    notifyDrained()
  }

  const failFatal = (message: string): void => {
    if (disposed) {
      return
    }
    epoch += 1
    clearAllTimers()
    closeAllConnections()
    clearInputQueue()
    clearPressedLocal()
    inputLost = false
    phase = 'error'
    errorMessage = message
    retryDetail = null
    waitingPill = null
    hasPicture = false
    quietly(() => surface.clear())
    publish()
    notifyPictureSource()
  }

  const inputIsConnected = (): boolean => stateSnapshot().inputConnected

  const enqueueEvent = (event: LiveInputEvent): void => {
    if (!liveInputEventSupportedOn(platform, event)) {
      return
    }
    pendingEvents.push(event)
    if (inFlightBatch === null) {
      scheduleFlush()
    }
  }

  const enqueueEvents = (events: ReadonlyArray<LiveInputEvent>): void => {
    let added = false
    for (const event of events) {
      if (liveInputEventSupportedOn(platform, event)) {
        pendingEvents.push(event)
        added = true
      }
    }
    if (added && inFlightBatch === null) {
      scheduleFlush()
    }
  }

  const scheduleFlush = (): void => {
    if (animationFrame !== null || inFlightBatch !== null || disposed) {
      return
    }
    animationFrame = scheduler.requestAnimationFrame(() => {
      animationFrame = null
      pumpInput()
    })
  }

  const pumpImmediate = (): void => {
    immediateFlush = true
    cancelAnimationFrame()
    pumpInput()
  }

  const pumpInput = (): void => {
    if (disposed || inFlightBatch !== null || pendingEvents.length === 0) {
      notifyDrained()
      return
    }
    if (activeConnection === null || activeConnection.ended || !visible) {
      return
    }
    const events = pendingEvents.splice(0, LIVE_INPUT_BATCH_EVENTS)
    // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: nextBatchSeq advances before the answer to this batch lands.
    const batchSeq = nextBatchSeq
    nextBatchSeq += 1
    for (const entry of retiringConnections) {
      if (entry.batchSeq === null) {
        entry.batchSeq = batchSeq
      }
    }
    const batch: LiveInputBatch = { viewerId: activeConnection.ticket.viewerId, batchSeq, events }
    inFlightBatch = { batchSeq, connection: activeConnection }
    rpc.sendInput(batch).then(
      () => {
        if (inFlightBatch !== null && inFlightBatch.batchSeq === batchSeq) {
          inFlightBatch = null
          acknowledgeBatch(batchSeq)
          if (immediateFlush && !disposed) {
            immediateFlush = false
            pumpInput()
          } else if (pendingEvents.length > 0 && visible && !disposed) {
            scheduleFlush()
          } else {
            notifyDrained()
          }
        }
      },
      (error: unknown) => {
        if (inFlightBatch === null || inFlightBatch.batchSeq !== batchSeq) {
          return
        }
        const sent = inFlightBatch.connection
        inFlightBatch = null
        acknowledgeBatch(batchSeq)
        if (disposed) {
          notifyDrained()
          return
        }
        if (sent !== activeConnection) {
          if (immediateFlush) {
            immediateFlush = false
            pumpInput()
          } else if (pendingEvents.length > 0) {
            scheduleFlush()
          } else {
            notifyDrained()
          }
          return
        }
        const reason = errorReasonOf(error)
        if (reason !== 'stale-batch') {
          inputLost = true
          clearPressedLocal()
          pendingEvents = []
          immediateFlush = false
          publish()
          if (activeConnection !== null && nextConnection === null && nextTicketCall === 0) {
            startNextConnection()
          }
        }
        if (pendingEvents.length > 0 && visible && !disposed) {
          if (immediateFlush) {
            immediateFlush = false
            pumpInput()
          } else {
            scheduleFlush()
          }
        } else {
          notifyDrained()
        }
      },
    )
  }

  const takeRetryDelay = (): number => {
    // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: retryDelayMs doubles before the old delay is returned.
    const delay = retryDelayMs
    retryDelayMs = Math.min(LIVE_RETRY_DELAY_MAX_MS, retryDelayMs * 2)
    return delay
  }

  const scheduleRetry = (): void => {
    if (retryTimer !== null || disposed || !visible || phase === 'error') {
      return
    }
    const delay = takeRetryDelay()
    retryTimer = scheduler.setTimeout(() => {
      retryTimer = null
      if (!disposed && visible && phase !== 'error' && activeConnection === null && nextConnection === null) {
        startActiveConnection()
      }
    }, delay)
  }

  const scheduleRenewalRetry = (): void => {
    if (renewalTimer !== null || disposed || !visible || phase === 'error') {
      return
    }
    const delay = takeRetryDelay()
    renewalTimer = scheduler.setTimeout(() => {
      renewalTimer = null
      if (disposed || !visible || phase === 'error') {
        return
      }
      if (activeConnection !== null && !activeConnection.ended) {
        if (nextConnection === null && nextTicketCall === 0) {
          startNextConnection()
        }
      } else if (nextConnection === null) {
        startActiveConnection()
      }
    }, delay)
  }

  const scheduleRenewal = (connection: Connection): void => {
    clearTimer(renewalTimer)
    renewalTimer = null
    if (!visible || disposed || phase === 'error') {
      return
    }
    const elapsed = Math.max(0, scheduler.now() - connection.startedAt)
    const delay = Math.max(0, liveRenewalDelay(connection.ticket.maxStreamMs) - elapsed)
    renewalTimer = scheduler.setTimeout(() => {
      renewalTimer = null
      if (disposed || !visible || phase === 'error') {
        return
      }
      if (activeConnection === connection && nextConnection === null) {
        startNextConnection()
      }
    }, delay)
  }

  const handleTicketFailure = (error: unknown, purpose: 'active' | 'next'): void => {
    const tag = errorTagOf(error)
    const reason = errorReasonOf(error)
    if (tag === 'DeviceNotOpen' || (tag === 'LiveTicketRefused' && (reason === 'not-open' || reason === 'ended'))) {
      failFatal(LIVE_ERROR_DEVICE_GONE)
      return
    }
    if (tag === 'DevicesOff' || tag === 'DeviceCockpitPersonOnly') {
      failFatal(LIVE_STREAM_FAILED_TEXT)
      return
    }
    if (purpose === 'active') {
      setWaitingPhase(LIVE_RETRY_CONNECTION_FAILED)
      scheduleRetry()
    } else if (activeConnection !== null && !activeConnection.ended) {
      scheduleRenewalRetry()
    } else {
      setWaitingPhase(LIVE_RETRY_CONNECTION_FAILED)
      scheduleRetry()
    }
  }

  const handleScreenFrame = (connection: Connection, screen: LiveScreenInfo): void => {
    if (connection.closed) {
      return
    }
    const previousInputAvailable = connection === activeConnection ? (connection.screen?.inputAvailable ?? false) : false
    connection.screen = screen
    if (connection !== activeConnection) {
      return
    }
    displayScreen = screen
    orientation = screen.orientation
    media = connection.media
    applyLayout()
    if (previousInputAvailable && !screen.inputAvailable) {
      releasePressed(true)
    }
    publish()
    notifyPictureSource()
  }

  const presentFrame = (connection: Connection, frame: LiveDecoderFrame, kind: 'h264' | 'jpeg'): void => {
    if (connection.closed || connection !== activeConnection) {
      return
    }
    try {
      surface.drawRaw(frame.image, frame.width, frame.height)
    } catch {
      failFatal(LIVE_ERROR_COULD_NOT_DISPLAY)
      return
    }
    if (kind === 'h264') {
      connection.h264Drawn = true
    }
    if (!hasPicture) {
      hasPicture = true
      clearFirstPictureTimeout()
    }
    retryDelayMs = LIVE_RETRY_DELAY_MS
    phase = 'streaming'
    errorMessage = null
    retryDetail = null
    resetWaitingPill()
    publish()
    notifyPictureSource()
  }

  const scheduleJpegPump = (connection: Connection): void => {
    if (connection.closed || connection.retired || connection.h264Drawn || connection.jpegInFlight || connection.pendingJpeg === null) {
      return
    }
    const payload = connection.pendingJpeg
    connection.pendingJpeg = null
    connection.jpegInFlight = true
    decoderFactory.decodeJpeg(payload).then(
      frame => {
        connection.jpegInFlight = false
        try {
          if (!connection.closed && !connection.retired && !connection.h264Drawn && (connection === activeConnection || connection === nextConnection)) {
            if (connection === nextConnection) {
              promoteConnection(connection)
            }
            if (connection === activeConnection) {
              presentFrame(connection, frame, 'jpeg')
            }
          }
        } finally {
          quietly(() => frame.close())
        }
        if (!connection.closed && !connection.retired && !connection.h264Drawn && connection.pendingJpeg !== null) {
          scheduleJpegPump(connection)
        }
      },
      () => {
        connection.jpegInFlight = false
        if (connection.closed || connection.retired) {
          return
        }
        if (connection.media === 'h264') {
          return
        }
        if (connection === nextConnection) {
          closeConnection(connection)
          nextConnection = null
          if (activeConnection !== null && !activeConnection.ended) {
            scheduleRenewalRetry()
          } else {
            setWaitingPhase(LIVE_RETRY_CONNECTION_FAILED)
            scheduleRetry()
          }
          return
        }
        if (connection === activeConnection) {
          failFatal(LIVE_ERROR_COULD_NOT_RECEIVE)
        }
      },
    )
  }

  const handleJpegFrame = (connection: Connection, payload: Uint8Array): void => {
    if (connection.closed || connection.retired || connection.h264Drawn) {
      return
    }
    connection.pendingJpeg = payload
    scheduleJpegPump(connection)
  }

  const handleDecoderErrorNow = (connection: Connection, error: unknown): void => {
    const message = errorMessageOf(error)
    if (connection.media !== 'h264' || preferredJpeg || platform === 'android') {
      if (connection === activeConnection) {
        failFatal(message === '' ? LIVE_ERROR_COULD_NOT_RECEIVE : liveDecoderMessageText(message))
      } else if (connection === nextConnection) {
        closeConnection(connection)
        nextConnection = null
        if (activeConnection !== null && !activeConnection.ended) {
          scheduleRenewalRetry()
        } else {
          setWaitingPhase(LIVE_RETRY_CONNECTION_FAILED)
          scheduleRetry()
        }
      }
      return
    }
    preferredJpeg = true
    if (connection === nextConnection) {
      closeConnection(connection)
      nextConnection = null
      if (activeConnection !== null && !activeConnection.ended) {
        scheduleRenewalRetry()
      } else {
        setWaitingPhase(LIVE_RETRY_DECODER_RESTARTED)
        startActiveConnection()
      }
      return
    }
    if (connection === activeConnection) {
      closeConnection(connection)
      activeConnection = null
      clearPressedLocal()
      clearInputQueue()
      inputLost = false
      setWaitingPhase(LIVE_RETRY_DECODER_RESTARTED)
      startActiveConnection()
    }
  }

  const installDecoder = (connection: Connection, info: LiveDecoderInfo): { readonly ok: true } | { readonly ok: false; readonly error: unknown } => {
    const previous = connection.decoder
    connection.decoder = null
    connection.decoderGeneration += 1
    if (previous !== null) {
      quietly(() => previous.close())
    }
    if (!decoderFactory.available) {
      return { ok: false, error: new Error('WebCodecs unavailable') }
    }
    const decoderGeneration = connection.decoderGeneration
    let created: LiveVideoDecoder | null = null
    try {
      const decoder = decoderFactory.create({
        output: frame => {
          if (connection.closed || connection.retired || connection.decoderGeneration !== decoderGeneration) {
            quietly(() => frame.close())
            return
          }
          try {
            if (connection === nextConnection) {
              promoteConnection(connection)
            }
            if (connection === activeConnection) {
              presentFrame(connection, frame, 'h264')
            }
          } finally {
            quietly(() => frame.close())
          }
        },
        error: error => {
          if (connection.closed || connection.retired || connection.decoderGeneration !== decoderGeneration) {
            return
          }
          handleDecoderError(connection, error, true)
        },
      })
      created = decoder
      const description = info.description === undefined ? null : decodeBase64(info.description)
      decoder.configure(info.codec, description)
      connection.decoder = decoder
      connection.decoderInfo = info
      connection.decoderDescription = description
      connection.needKey = true
      return { ok: true }
    } catch (error) {
      quietly(() => created?.close())
      return { ok: false, error }
    }
  }

  const handleDecoderError = (connection: Connection, error: unknown, recover = false): void => {
    if (connection.closed || connection.retired) {
      return
    }
    if (connection === activeConnection && connection.media === 'h264' && !preferredJpeg && connection.h264Drawn) {
      if (recover && connection.decoderInfo !== null) {
        installDecoder(connection, connection.decoderInfo)
      }
      connection.needKey = true
      startKeyWait(connection, () => handleDecoderErrorNow(connection, error))
      return
    }
    handleDecoderErrorNow(connection, error)
  }

  const configureDecoder = (connection: Connection, info: LiveDecoderInfo): void => {
    if (connection.closed || connection.retired) {
      return
    }
    const installed = installDecoder(connection, info)
    if (!installed.ok) {
      handleDecoderError(connection, installed.error)
      return
    }
    startKeyWait(connection, () => handleConnectionFailure(connection, LIVE_RETRY_CONNECTION_FAILED))
  }

  const handleH264Frame = (connection: Connection, frame: Extract<LiveFrame, { readonly _tag: 'key' | 'delta' }>): void => {
    if (connection.closed || connection.retired) {
      return
    }
    const decoder = connection.decoder
    if (decoder === null || decoder.state !== 'configured') {
      return
    }
    if (frame._tag === 'delta' && connection.needKey) {
      return
    }
    if (decoder.decodeQueueSize >= LIVE_DECODE_MAX_QUEUED_FRAMES) {
      const info = connection.decoderInfo
      let reset = false
      if (typeof decoder.reset === 'function' && info !== null) {
        try {
          decoder.reset()
          decoder.configure(info.codec, connection.decoderDescription)
          reset = true
        } catch (error) {
          handleDecoderError(connection, error, true)
          return
        }
      }
      connection.needKey = true
      if (!reset || frame._tag !== 'key') {
        startKeyWait(connection, () => handleConnectionFailure(connection, LIVE_RETRY_CONNECTION_FAILED))
        return
      }
    }
    try {
      if (frame._tag === 'key') {
        decoder.decode('key', connection.nextTimestamp, frame.payload)
        connection.needKey = false
        clearKeyWait(connection)
      } else {
        decoder.decode('delta', connection.nextTimestamp, frame.payload)
      }
      connection.nextTimestamp += 16_667
    } catch (error) {
      handleDecoderError(connection, error, true)
    }
  }

  const promoteConnection = (connection: Connection): void => {
    if (connection.closed || connection !== nextConnection) {
      return
    }
    // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: activeConnection is replaced by the promoted connection before the old one is closed or retired.
    const previous = activeConnection
    nextConnection = null
    activeConnection = connection
    inputLost = false
    if (connection.screen !== null) {
      displayScreen = connection.screen
      orientation = connection.screen.orientation
    }
    media = connection.media
    applyLayout()
    const held = activePointer !== null || pressedKeys.length > 0
    const rebegin = rebeginLiveViewerInput(currentViewerState())
    if (previous !== null && previous !== connection) {
      if (held) {
        clearKeyWait(previous)
        previous.retired = true
        const entry: RetiringConnection = { connection: previous, batchSeq: null, timer: 0 }
        entry.timer = scheduler.setTimeout(() => closeRetiring(entry), LIVE_RETIRE_TIMEOUT_MS)
        retiringConnections.push(entry)
      } else {
        closeConnection(previous)
      }
    }
    if (held && rebegin.events.length > 0) {
      pendingEvents = [...rebegin.events.filter(event => liveInputEventSupportedOn(platform, event)), ...pendingEvents]
      pumpImmediate()
    }
    if (pendingEvents.length > 0) {
      scheduleFlush()
    }
    scheduleRenewal(connection)
    publish()
  }

  const readConnection = async (connection: Connection, chunks: AsyncIterable<Uint8Array>, readEpoch: number): Promise<void> => {
    try {
      for await (const chunk of chunks) {
        if (connection.closed || disposed || readEpoch !== epoch) {
          return
        }
        if (connection.retired) {
          continue
        }
        const step = decodeLiveFrameChunk(connection.pendingBytes, chunk)
        connection.pendingBytes = step.rest
        if (step.error !== null) {
          handleConnectionFailure(connection, LIVE_RETRY_CONNECTION_FAILED)
          return
        }
        for (const frame of step.frames) {
          if (connection.closed || disposed || readEpoch !== epoch) {
            return
          }
          if (connection.retired) {
            continue
          }
          handleFrame(connection, frame)
        }
      }
      if (!connection.closed && !connection.retired && !connection.ended && !disposed && readEpoch === epoch) {
        handleConnectionFailure(connection, LIVE_RETRY_CONNECTION_FAILED)
      }
    } catch {
      if (!connection.closed && !connection.retired && !connection.ended && !disposed && readEpoch === epoch) {
        handleConnectionFailure(connection, LIVE_RETRY_CONNECTION_FAILED)
      }
    }
  }

  const handleFrame = (connection: Connection, frame: LiveFrame): void => {
    if (connection.closed || connection.retired) {
      return
    }
    Match.value(frame).pipe(
      Match.tag('screen', frame => handleScreenFrame(connection, frame.screen)),
      Match.tag('decoder', frame => {
        if (connection.media === 'h264') {
          configureDecoder(connection, frame.decoder)
        }
      }),
      Match.tag('key', 'delta', frame => {
        if (connection.media === 'h264') {
          handleH264Frame(connection, frame)
        }
      }),
      Match.tag('jpeg', frame => handleJpegFrame(connection, frame.payload)),
      Match.tag('end', frame => handleEndFrame(connection, frame.reason)),
      Match.exhaustive,
    )
  }

  const handleConnectionFailure = (connection: Connection, detail: string): void => {
    if (connection.closed || connection.retired || disposed) {
      return
    }
    if (connection === nextConnection) {
      closeConnection(connection)
      nextConnection = null
      if (activeConnection !== null && !activeConnection.ended) {
        scheduleRenewalRetry()
      } else {
        setWaitingPhase(detail)
        scheduleRetry()
      }
      return
    }
    if (connection === activeConnection) {
      closeConnection(connection)
      activeConnection = null
      clearPressedLocal()
      clearInputQueue()
      inputLost = false
      setWaitingPhase(detail)
      if (nextConnection === null) {
        scheduleRetry()
      }
    }
  }

  const handleEndFrame = (connection: Connection, reason: string): void => {
    if (connection.closed || connection.retired) {
      return
    }
    connection.ended = true
    if (reason === 'device-closed' || reason === 'devices-off') {
      failFatal(liveLeaseEndedText(reason))
      return
    }
    if (connection === nextConnection) {
      handleConnectionFailure(connection, LIVE_RETRY_CONNECTION_FAILED)
      return
    }
    if (connection !== activeConnection) {
      closeConnection(connection)
      return
    }
    if (reason === 'max-lifetime') {
      closeConnection(connection)
      activeConnection = null
      clearPressedLocal()
      clearInputQueue()
      inputLost = false
      if (nextConnection === null) {
        if (hasPicture) {
          publish()
          startActiveConnection()
        } else {
          setWaitingPhase(LIVE_RETRY_STOPPED_RECEIVING)
          scheduleRetry()
        }
      } else {
        publish()
      }
      return
    }
    handleConnectionFailure(connection, LIVE_RETRY_CONNECTION_FAILED)
  }

  const openConnection = (ticket: LiveTicket, connectionMedia: LiveMedia, purpose: 'active' | 'next', readEpoch: number): void => {
    if (disposed || readEpoch !== epoch) {
      return
    }
    const connection: Connection = {
      id: nextConnectionId,
      ticket,
      media: connectionMedia,
      abort: new AbortController(),
      startedAt: scheduler.now(),
      screen: null,
      decoder: null,
      decoderInfo: null,
      decoderDescription: null,
      decoderGeneration: 0,
      needKey: true,
      closed: false,
      ended: false,
      retired: false,
      h264Drawn: false,
      nextTimestamp: 0,
      pendingBytes: new Uint8Array(0),
      pendingJpeg: null,
      jpegInFlight: false,
      keyWaitTimer: null,
      keyWaitFallback: null,
    }
    nextConnectionId += 1
    if (purpose === 'active') {
      activeConnection = connection
      inputLost = false
      scheduleRenewal(connection)
    } else {
      nextConnection = connection
    }
    rpc.openStream(ticket.ticket, connection.abort.signal).then(
      chunks => {
        if (connection.closed || disposed || readEpoch !== epoch) {
          return
        }
        void readConnection(connection, chunks, readEpoch)
      },
      () => {
        if (connection.closed || disposed || readEpoch !== epoch) {
          return
        }
        handleConnectionFailure(connection, LIVE_RETRY_CONNECTION_FAILED)
      },
    )
  }

  const startActiveConnection = (): void => {
    if (disposed || !visible || phase === 'error' || activeConnection !== null || nextConnection !== null || activeTicketCall !== 0) {
      return
    }
    // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: the callbacks compare it against the epoch as it is when the ticket answer lands.
    const readEpoch = epoch
    const call = ++nextConnectionTicketCall
    activeTicketCall = call
    const requestedMedia: LiveMedia = preferredJpeg ? 'jpeg' : 'h264'
    rpc.requestTicket({ threadId, deviceId: asDeviceId(deviceId), media: requestedMedia }).then(
      ticket => {
        if (activeTicketCall === call) {
          activeTicketCall = 0
        }
        if (disposed || readEpoch !== epoch || !visible || phase === 'error' || activeConnection !== null) {
          return
        }
        openConnection(ticket, requestedMedia, 'active', readEpoch)
      },
      (error: unknown) => {
        if (activeTicketCall === call) {
          activeTicketCall = 0
        }
        if (disposed || readEpoch !== epoch || !visible || phase === 'error') {
          return
        }
        handleTicketFailure(error, 'active')
      },
    )
  }

  const startNextConnection = (): void => {
    if (disposed || !visible || phase === 'error' || nextConnection !== null || nextTicketCall !== 0) {
      return
    }
    renewalTimer = clearTimer(renewalTimer)
    // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: the callbacks compare it against the epoch as it is when the ticket answer lands.
    const readEpoch = epoch
    const call = ++nextConnectionTicketCall
    nextTicketCall = call
    const requestedMedia: LiveMedia = preferredJpeg ? 'jpeg' : 'h264'
    rpc.requestTicket({ threadId, deviceId: asDeviceId(deviceId), media: requestedMedia }).then(
      ticket => {
        if (nextTicketCall === call) {
          nextTicketCall = 0
        }
        if (disposed || readEpoch !== epoch || !visible || phase === 'error') {
          return
        }
        if (nextConnection !== null) {
          return
        }
        if (activeConnection === null || activeConnection.ended) {
          openConnection(ticket, requestedMedia, 'active', readEpoch)
        } else {
          openConnection(ticket, requestedMedia, 'next', readEpoch)
        }
      },
      (error: unknown) => {
        if (nextTicketCall === call) {
          nextTicketCall = 0
        }
        if (disposed || readEpoch !== epoch || !visible || phase === 'error') {
          return
        }
        handleTicketFailure(error, 'next')
      },
    )
  }

  const currentViewerState = (): LiveViewerInputState => ({
    activePointer: activePointer === null ? null : { x: activePointer.x, y: activePointer.y },
    pressedKeys: [...pressedKeys],
    lastBatchSeq: null,
  })

  const releasePressed = (allowWhileUnavailable = false): void => {
    const released = releaseLiveViewerInput(currentViewerState())
    if (released.events.length === 0) {
      return
    }
    const canSend = activeConnection !== null && !activeConnection.ended && visible && !disposed
    if (activePointer !== null) {
      const pointerId = activePointer.pointerId
      quietly(() => surface.releasePointerCapture(pointerId))
    }
    activePointer = null
    pressedKeys = []
    if (!canSend) {
      return
    }
    const unavailable = !inputIsConnected()
    if (unavailable && !allowWhileUnavailable) {
      if (activeConnection !== null && activeConnection.screen !== null && !activeConnection.screen.inputAvailable) {
        return
      }
    }
    for (const event of released.events) {
      if (liveInputEventSupportedOn(platform, event)) {
        pendingEvents.push(event)
      }
    }
    pumpImmediate()
  }

  const addPressedKey = (event: LiveKeyInput): void => {
    const press: LiveKeyPress = { code: event.code, key: event.key, modifiers: modifiersOf(event) }
    pressedKeys = [...pressedKeys.filter(existing => existing.code !== event.code), press]
  }

  const removePressedKey = (code: string): void => {
    pressedKeys = pressedKeys.filter(existing => existing.code !== code)
  }

  const inputControl: LiveScreenInputControl = {
    sendTouch: events => {
      if (!inputIsConnected()) {
        return
      }
      for (const event of events) {
        if (event._tag === 'pointer') {
          enqueueEvent({ _tag: 'pointer', action: event.action, x: Math.min(1, Math.max(0, event.x)), y: Math.min(1, Math.max(0, event.y)) })
        } else {
          enqueueEvent(event)
        }
      }
    },
    sendButton: button => {
      if (inputIsConnected()) {
        enqueueEvent({ _tag: 'button', button })
      }
    },
    rotate: () => {
      if (inputIsConnected()) {
        enqueueEvent({ _tag: 'rotate' })
      }
    },
    reconnect: () => {
      restart()
    },
    keyDown: event => runtime.keyDown(event),
    keyUp: event => runtime.keyUp(event),
    paste: text => runtime.paste(text),
    blur: () => runtime.blur(),
    windowBlur: () => runtime.windowBlur(),
  }

  const runtime = {
    start: (): void => {
      if (started || disposed) {
        return
      }
      started = true
      if (!visible) {
        publish()
        return
      }
      phase = 'connecting'
      retryDetail = null
      publish()
      scheduleFirstPictureTimeout()
      startActiveConnection()
    },
    setVisible: (nextVisible: boolean): void => {
      if (disposed) {
        return
      }
      if (nextVisible === visible) {
        if (nextVisible && started) {
          runtime.start()
        }
        return
      }
      if (!nextVisible) {
        visible = false
        epoch += 1
        clearAllTimers()
        resetWaitingPill()
        clearInputQueue()
        clearPressedLocal()
        inputLost = false
        closeAllConnections()
        if (started && phase !== 'error') {
          phase = 'connecting'
          retryDetail = null
          resetWaitingPill()
          publish()
          notifyPictureSource()
        }
        return
      }
      visible = true
      if (!started) {
        return
      }
      if (phase === 'error') {
        publish()
        return
      }
      retryDelayMs = LIVE_RETRY_DELAY_MS
      phase = 'connecting'
      retryDetail = null
      resetWaitingPill()
      scheduleWaitingPill()
      if (!hasPicture) {
        scheduleFirstPictureTimeout()
      }
      publish()
      startActiveConnection()
    },
    setViewport: (width: number, height: number): void => {
      viewportWidth = Math.max(0, width)
      viewportHeight = Math.max(0, height)
      applyLayout()
    },
    update: (next: LiveScreenRuntimeUpdate): void => {
      if (next.onPictureSource !== undefined && next.onPictureSource !== onPictureSource) {
        if (onPictureSource !== null) {
          onPictureSource(null)
        }
        onPictureSource = next.onPictureSource
        sourceReported = null
        notifyPictureSource()
      }
      if (next.onInputControl !== undefined && next.onInputControl !== onInputControl) {
        if (onInputControl !== null) {
          onInputControl(null)
        }
        onInputControl = next.onInputControl
        if (onInputControl !== null) {
          onInputControl(inputControl)
        }
      }
      const identityChanged =
        (next.threadId !== undefined && next.threadId !== threadId) ||
        (next.deviceId !== undefined && next.deviceId !== deviceId) ||
        (next.platform !== undefined && next.platform !== platform) ||
        (next.generation !== undefined && next.generation !== generation)
      if (next.threadId !== undefined) {
        threadId = next.threadId
      }
      if (next.deviceId !== undefined) {
        deviceId = next.deviceId
      }
      if (next.platform !== undefined) {
        platform = next.platform
      }
      if (next.generation !== undefined) {
        generation = next.generation
      }
      if (identityChanged) {
        restart()
      }
    },
    keyDown: (event: LiveKeyInput) => {
      const decision: LiveKeyDecision = liveKeyDownDecision(platform, event)
      if (!inputIsConnected()) {
        return { preventDefault: false }
      }
      for (const liveEvent of decision.events) {
        if (liveEvent._tag === 'key' && liveEvent.action === 'down' && event.meta) {
          enqueueEvent(liveEvent)
          enqueueEvent({ ...liveEvent, action: 'up' })
          continue
        }
        if (liveEvent._tag === 'key' && liveEvent.action === 'down') {
          addPressedKey(event)
        }
        enqueueEvent(liveEvent)
      }
      return { preventDefault: decision.preventDefault }
    },
    keyUp: (event: LiveKeyInput) => {
      const decision = liveKeyUpDecision(platform, event)
      const held = pressedKeys.some(press => press.code === event.code)
      if (!inputIsConnected()) {
        removePressedKey(event.code)
        return { preventDefault: false }
      }
      if (held && decision.events.length > 0) {
        enqueueEvents(decision.events)
      }
      removePressedKey(event.code)
      return { preventDefault: decision.preventDefault }
    },
    paste: (text: string): void => {
      if (!inputIsConnected()) {
        return
      }
      const events = livePasteEvents(platform, text)
      if (events.length > 0) {
        enqueueEvents(events)
      }
    },
    pointerDown: (input: {
      readonly pointerId: number
      readonly button: number
      readonly clientX: number
      readonly clientY: number
      readonly pointerType: string
    }): boolean => {
      if (input.button !== 0) {
        return false
      }
      surface.focus()
      if (activePointer !== null || !inputIsConnected()) {
        return false
      }
      const point = livePointerNormalised(input.clientX, input.clientY, surface.rect())
      activePointer = { pointerId: input.pointerId, x: point.x, y: point.y, pointerType: input.pointerType }
      quietly(() => surface.setPointerCapture(input.pointerId))
      enqueueEvent({ _tag: 'pointer', action: 'begin', x: point.x, y: point.y })
      return true
    },
    pointerMove: (input: { readonly pointerId: number; readonly clientX: number; readonly clientY: number }): boolean => {
      if (activePointer === null || activePointer.pointerId !== input.pointerId || !inputIsConnected()) {
        return false
      }
      const point = livePointerNormalised(input.clientX, input.clientY, surface.rect())
      activePointer = { ...activePointer, x: point.x, y: point.y }
      enqueueEvent({ _tag: 'pointer', action: 'move', x: point.x, y: point.y })
      return true
    },
    pointerUp: (input: { readonly pointerId: number; readonly clientX: number; readonly clientY: number }): boolean => {
      if (activePointer === null || activePointer.pointerId !== input.pointerId) {
        return false
      }
      const point = livePointerNormalised(input.clientX, input.clientY, surface.rect())
      const pointerId = activePointer.pointerId
      activePointer = null
      quietly(() => surface.releasePointerCapture(pointerId))
      if (!inputIsConnected()) {
        return false
      }
      enqueueEvent({ _tag: 'pointer', action: 'end', x: point.x, y: point.y })
      return true
    },
    pointerCancel: (input: { readonly pointerId: number }): boolean => {
      if (activePointer === null || activePointer.pointerId !== input.pointerId) {
        return false
      }
      const pointerId = activePointer.pointerId
      const x = activePointer.x
      const y = activePointer.y
      activePointer = null
      quietly(() => surface.releasePointerCapture(pointerId))
      if (inputIsConnected()) {
        enqueueEvent({ _tag: 'pointer', action: 'end', x, y })
      }
      return true
    },
    lostPointerCapture: (input: { readonly pointerId: number }): boolean => {
      if (activePointer === null || activePointer.pointerId !== input.pointerId) {
        return false
      }
      const x = activePointer.x
      const y = activePointer.y
      activePointer = null
      if (inputIsConnected()) {
        enqueueEvent({ _tag: 'pointer', action: 'end', x, y })
      }
      return true
    },
    blur: (): void => {
      releasePressed()
      activePointer = null
    },
    windowBlur: (): void => {
      releasePressed()
      activePointer = null
    },
    sendTouch: inputControl.sendTouch,
    sendButton: inputControl.sendButton,
    rotate: inputControl.rotate,
    reconnect: () => restart(),
    dispose: async (): Promise<void> => {
      if (disposed) {
        return
      }
      if (activeConnection !== null && !activeConnection.ended && (activePointer !== null || pressedKeys.length > 0)) {
        releasePressed(true)
        let timeoutHandle: number | null = null
        await Promise.race([
          waitForInputDrain(),
          new Promise<void>(resolve => {
            timeoutHandle = scheduler.setTimeout(resolve, 500)
          }),
        ])
        if (timeoutHandle !== null) {
          scheduler.clearTimeout(timeoutHandle)
        }
      }
      epoch += 1
      clearAllTimers()
      closeAllConnections()
      clearInputQueue()
      clearPressedLocal()
      disposed = true
      // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: the field is cleared before the old callback hears that the picture is gone.
      const oldPicture = onPictureSource
      onPictureSource = null
      sourceReported = null
      if (oldPicture !== null) {
        oldPicture(null)
      }
      // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: the field is cleared before the old callback hears that the input is gone.
      const oldInput = onInputControl
      onInputControl = null
      if (oldInput !== null) {
        oldInput(null)
      }
    },
  }

  const restart = (): void => {
    if (disposed) {
      return
    }
    epoch += 1
    clearAllTimers()
    clearInputQueue()
    clearPressedLocal()
    closeAllConnections()
    preferredJpeg = !decoderFactory.available
    retryDelayMs = LIVE_RETRY_DELAY_MS
    phase = 'connecting'
    hasPicture = false
    errorMessage = null
    retryDetail = null
    waitingPill = null
    inputLost = false
    displayScreen = null
    orientation = null
    media = null
    quietly(() => surface.clear())
    publish()
    notifyPictureSource()
    if (started && visible) {
      scheduleFirstPictureTimeout()
      startActiveConnection()
    }
  }

  if (onInputControl !== null) {
    onInputControl(inputControl)
  }

  return runtime
}

export type LiveScreenRuntime = ReturnType<typeof createLiveScreenRuntime>
