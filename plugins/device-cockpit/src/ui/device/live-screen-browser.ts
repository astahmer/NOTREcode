/* oxlint-disable antislop/no-export-bag -- the live screen's browser seam: the page runtime, the RPC, the decoder factory, the scheduler and the DOM surface are built together by the live-screen view and its transport test. */
import type { TransportClient } from '@notrecode/transport/client'
import { Effect } from 'effect'
import { deviceCockpitLiveInput } from '../../contracts/operations/live-input.ts'
import { deviceCockpitLiveTicket } from '../../contracts/operations/live-ticket.ts'
import { deviceCockpitPluginId } from '../../domain/device-cockpit-identity.ts'
import type { LiveDisplayLayout } from '../../domain/device-live-display.ts'
import type { LiveDecoderFactory, LiveDecoderFrame, LiveScreenRpc, LiveScreenScheduler, LiveScreenSurface, LiveVideoDecoder } from './live-screen-runtime.ts'

const readerIterable = (body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> => {
  const reader = body.getReader()
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      return {
        next: async () => {
          const result = await reader.read()
          if (result.done === true) {
            return { done: true, value: undefined }
          }
          return { done: false, value: result.value }
        },
        return: async () => {
          await reader.cancel()
          return { done: true, value: undefined }
        },
      }
    },
  }
}

const quietly = (action: () => void): void => {
  try {
    action()
  } catch {
    return
  }
}

export const createLiveScreenRpc = (client: TransportClient, fetchImpl: typeof fetch = globalThis.fetch): LiveScreenRpc => ({
  // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the browser transport boundary: LiveScreenRpc is the Promise-based seam the canvas runtime drives, so the Effect client is run here once per ticket.
  requestTicket: input => Effect.runPromise(client.invoke(deviceCockpitLiveTicket, input)),
  // oxlint-disable-next-line effect-antislop/no-domain-effect-run -- the same browser transport boundary: one Promise per input batch for the canvas input pump.
  sendInput: input => Effect.runPromise(client.invoke(deviceCockpitLiveInput, input)),
  openStream: async (ticket, signal) => {
    const response = await fetchImpl(`/plugins/${deviceCockpitPluginId}/live?ticket=${encodeURIComponent(ticket)}`, {
      method: 'GET',
      signal,
      cache: 'no-store',
    })
    if (!response.ok || response.body === null) {
      throw new Error(`Live video stream failed with status ${response.status}.`)
    }
    return readerIterable(response.body)
  },
})

export const createBrowserDecoderFactory = (): LiveDecoderFactory => {
  const available = typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined' && typeof createImageBitmap !== 'undefined'
  return {
    available,
    create: handlers => {
      if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
        throw new Error('WebCodecs unavailable')
      }
      const native = new VideoDecoder({
        output: frame => {
          handlers.output({
            image: frame,
            width: frame.displayWidth || frame.codedWidth,
            height: frame.displayHeight || frame.codedHeight,
            close: () => frame.close(),
          })
        },
        error: error => handlers.error(error),
      })
      const decoder: LiveVideoDecoder = {
        get state() {
          return native.state
        },
        get decodeQueueSize() {
          return native.decodeQueueSize
        },
        configure: (codec, description) => {
          native.configure({ codec, optimizeForLatency: true, ...(description === null ? null : { description }) })
        },
        decode: (type, timestamp, data) => {
          native.decode(new EncodedVideoChunk({ type, timestamp, data }))
        },
        reset: () => {
          native.reset()
        },
        close: () => {
          native.close()
        },
      }
      return decoder
    },
    decodeJpeg: async payload => {
      if (typeof createImageBitmap === 'undefined') {
        throw new Error('Image decoding unavailable')
      }
      const buffer = new ArrayBuffer(payload.byteLength)
      new Uint8Array(buffer).set(payload)
      const bitmap = await createImageBitmap(new Blob([buffer], { type: 'image/jpeg' }))
      const frame: LiveDecoderFrame = {
        image: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => {
          bitmap.close()
        },
      }
      return frame
    },
  }
}

export const browserScheduler: LiveScreenScheduler = {
  now: () => performance.now(),
  setTimeout: (callback, milliseconds) => window.setTimeout(callback, milliseconds),
  clearTimeout: handle => {
    window.clearTimeout(handle)
  },
  requestAnimationFrame: callback => {
    if (typeof window.requestAnimationFrame === 'function') {
      return window.requestAnimationFrame(() => {
        callback()
      })
    }
    return window.setTimeout(callback, 16)
  },
  cancelAnimationFrame: handle => {
    if (typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(handle)
    } else {
      window.clearTimeout(handle)
    }
  },
}

export const makeDomSurface = (canvas: HTMLCanvasElement, frame: HTMLElement): LiveScreenSurface => ({
  rect: () => {
    const box = frame.getBoundingClientRect()
    return { left: box.left, top: box.top, width: box.width, height: box.height }
  },
  focus: () => {
    canvas.focus()
  },
  setPointerCapture: pointerId => {
    quietly(() => canvas.setPointerCapture(pointerId))
  },
  releasePointerCapture: pointerId => {
    quietly(() => {
      if (canvas.hasPointerCapture(pointerId)) {
        canvas.releasePointerCapture(pointerId)
      }
    })
  },
  clear: () => {
    const context = canvas.getContext('2d', { alpha: false })
    if (context !== null) {
      context.setTransform(1, 0, 0, 1, 0, 0)
      context.clearRect(0, 0, canvas.width, canvas.height)
    }
  },
  drawRaw: (image, width, height) => {
    const context = canvas.getContext('2d', { alpha: false })
    if (context === null) {
      throw new Error('Could not get the device canvas context.')
    }
    if (canvas.width !== width) {
      canvas.width = width
    }
    if (canvas.height !== height) {
      canvas.height = height
    }
    context.setTransform(1, 0, 0, 1, 0, 0)
    context.drawImage(image, 0, 0, width, height)
  },
  applyLayout: (layout: LiveDisplayLayout) => {
    frame.style.width = `${layout.frameWidth}px`
    frame.style.height = `${layout.frameHeight}px`
    canvas.style.width = `${layout.canvasCssWidth}px`
    canvas.style.height = `${layout.canvasCssHeight}px`
    canvas.style.left = `${layout.canvasLeft}px`
    canvas.style.top = `${layout.canvasTop}px`
    canvas.style.transform = `rotate(${layout.rotationDegrees}deg)`
  },
})
