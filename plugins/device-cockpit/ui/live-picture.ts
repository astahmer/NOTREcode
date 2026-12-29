import { Effect, type Scope } from 'effect'
import { encodeLiveFrame } from '../src/domain/device-live.ts'
import liveTestPictureUrl from '../test/support/fixtures/live-test-pattern.jpg?inline'

/**
 * The scene viewer's live picture: the repository's test pattern (`test/support/fixtures/live-test-pattern.jpg`), sent
 * as a screen description and one JPEG frame in the live screen's own frame format. No device, server or stream starts.
 */

const decodeDataUrl = (url: string): Uint8Array => {
  const comma = url.indexOf(',')
  const binary = atob(comma === -1 ? url : url.slice(comma + 1))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

const picture = decodeDataUrl(liveTestPictureUrl)

export const liveTestPictureChunk = (): Uint8Array => {
  const screen = encodeLiveFrame({
    _tag: 'screen',
    flags: 0,
    timestamp: 0,
    screen: {
      width: 300,
      height: 650,
      orientation: 'portrait',
      quarterTurns: 0,
      inputAvailable: true,
      inputUnavailableReason: null,
    },
  })
  const jpeg = encodeLiveFrame({ _tag: 'jpeg', flags: 0, timestamp: 0, payload: picture })
  const chunk = new Uint8Array(screen.length + jpeg.length)
  chunk.set(screen, 0)
  chunk.set(jpeg, screen.length)
  return chunk
}

/**
 * Stands in for the plugin's live route and for WebCodecs while the scope lives: the live screen picks JPEG when
 * WebCodecs is unavailable, and fetch answers the live route with one screen frame and one JPEG frame of the test
 * picture. No device, server or stream starts; the previous globals come back when the scope closes.
 */
export const liveTestPictureStandIn: Effect.Effect<void, never, Scope.Scope> = Effect.acquireRelease(
  Effect.sync(() => {
    const chunk = liveTestPictureChunk()
    const previousVideoDecoder: unknown = globalThis.VideoDecoder
    const previousFetch = globalThis.fetch
    Object.defineProperty(globalThis, 'VideoDecoder', { value: undefined, configurable: true, writable: true })
    globalThis.fetch = (input, init) => {
      const url = input instanceof URL ? input.href : input instanceof Request ? input.url : input
      if (!url.includes('/plugins/device-cockpit/live?')) return previousFetch.call(globalThis, input, init)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk)
          const signal = init?.signal
          if (signal !== null && signal !== undefined) {
            if (signal.aborted) {
              controller.error(new DOMException('Aborted', 'AbortError'))
              return
            }
            signal.addEventListener(
              'abort',
              () => {
                try {
                  controller.error(new DOMException('Aborted', 'AbortError'))
                } catch {
                  return
                }
              },
              { once: true },
            )
          }
        },
      })
      return Promise.resolve(new Response(body, { status: 200, headers: { 'content-type': 'application/octet-stream' } }))
    }
    return () => {
      Object.defineProperty(globalThis, 'VideoDecoder', { value: previousVideoDecoder, configurable: true, writable: true })
      globalThis.fetch = previousFetch
    }
  }),
  restore => Effect.sync(restore),
)
