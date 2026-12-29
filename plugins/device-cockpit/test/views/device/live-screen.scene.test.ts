import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { liveScreenAccessibleName } from '../../../src/domain/device-live-copy.ts'
import { initialLiveScreenState } from '../../../src/ui/device/live-screen-state.ts'
import type { LiveScreenState } from '../../../src/ui/device/live-screen-state.ts'
import { deviceCockpitLiveTicket } from '../../../src/contracts/operations/live-ticket.ts'
import { LiveScreen, LiveScreenMessage, LiveScreenMount } from '../../../src/ui/device/live-screen.ts'
import { answerOperation, makeFakeKernelClient } from '../../support/views/testing/fake-kernel-client.ts'
import { mountRun } from '../../support/views/testing/mount-run.ts'

const props = {
  threadId: 'thread-1',
  deviceId: 'fake-ios-phone',
  platform: 'ios' as const,
  deviceName: 'Fake iPhone 17',
  deviceDescription: 'localhost · Fake iOS 1.0',
  reserveRail: true,
}

const mountArgs = (generation = 0, overrides: Partial<{ readonly platform: 'ios' | 'android' }> = {}) => ({
  threadId: props.threadId,
  deviceId: props.deviceId,
  platform: overrides.platform ?? props.platform,
  generation,
  onPictureSource: null,
  onInputControl: null,
})

const streamingState = (overrides: Partial<LiveScreenState> = {}): LiveScreenState => ({
  ...initialLiveScreenState,
  phase: 'streaming',
  hasPicture: true,
  inputConnected: true,
  orientation: 'landscape_left',
  media: 'h264',
  ...overrides,
})

describe('LiveScreen scene', () => {
  it.effect('shows the connecting view, then a live canvas, pills and the alert with Reconnect', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LiveScreen, props)
      s.expect(HtmlLocator.role('status'))
        .toExist()
        .expect(Locator.text('Fake iPhone 17'))
        .toExist()
        .expect(Locator.text('localhost · Fake iOS 1.0'))
        .toExist()
        .expect(Locator.text('Connecting video…'))
        .toExist()
        .expect(Locator.attr('data-live-loading-tile'))
        .toExist()
        .expect(Locator.attr('data-live-spinner'))
        .toExist()
        .expect(HtmlLocator.role('progressbar', { name: 'Step 2 of 2: connect video' }))
        .toExist()
        .expect(HtmlLocator.role('application', { name: liveScreenAccessibleName('ios') }))
        .toExist()
        .expect(Locator.attr('data-live-frame'))
        .toExist()
        .expect(Locator.attr('data-live-phase', 'connecting'))
        .toExist()
        .expectMount(LiveScreenMount(mountArgs()))

      s.mounted(LiveScreenMount, streamingState())
        .expect(HtmlLocator.role('status'))
        .toBeAbsent()
        .expect(Locator.attr('data-live-phase', 'streaming'))
        .toExist()
        .expect(Locator.attr('data-live-orientation', 'landscape_left'))
        .toExist()
        .expect(Locator.attr('data-live-media', 'h264'))
        .toExist()
        .expect(Locator.attr('data-live-input-connected', 'true'))
        .toExist()
        .expect(Locator.attr('data-live-waiting'))
        .toBeAbsent()
        .expectMount(LiveScreenMount(mountArgs()))

      s.mounted(
        LiveScreenMount,
        streamingState({
          phase: 'connecting',
          inputConnected: false,
          waitingPill: 'Waiting for device video…',
          inputPill: 'Input disconnected (Simulator input is unavailable), reconnecting…',
        }),
      )
        .expect(Locator.attr('data-live-waiting'))
        .toHaveText('Waiting for device video…')
        .expect(Locator.attr('data-live-input-pill'))
        .toHaveText('Input disconnected (Simulator input is unavailable), reconnecting…')
        .expect(HtmlLocator.role('status'))
        .toBeAbsent()
        .expectMount(LiveScreenMount(mountArgs()))

      s.mounted(
        LiveScreenMount,
        streamingState({
          phase: 'error',
          hasPicture: false,
          error: 'No video received from the device. Reconnect to try again.',
          orientation: null,
          media: null,
        }),
      )
        .expect(HtmlLocator.role('status'))
        .toBeAbsent()
        .expect(HtmlLocator.role('alert'))
        .toHaveText(/No video received from the device/)
        .click(HtmlLocator.role('button', { name: 'Reconnect' }))
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .expect(HtmlLocator.role('status'))
        .toExist()
        .expect(Locator.attr('data-live-phase', 'connecting'))
        .toExist()
        .expectMount(LiveScreenMount(mountArgs(1)))
    }),
  )

  it.effect('names the Android screen and shows a loading retry detail', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LiveScreen, {
        threadId: props.threadId,
        deviceId: props.deviceId,
        platform: 'android',
        reserveRail: true,
      })
      s.expect(HtmlLocator.role('application', { name: liveScreenAccessibleName('android') }))
        .toExist()
        .expectMount(LiveScreenMount(mountArgs(0, { platform: 'android' })))
      s.mounted(LiveScreenMount, {
        ...initialLiveScreenState,
        retryDetail: 'Device stream connection failed. Reconnecting…',
      })
        .expect(Locator.text('Device stream connection failed. Reconnecting…'))
        .toExist()
        .expect(Locator.attr('data-live-loading'))
        .toExist()
        .expectMount(LiveScreenMount(mountArgs(0, { platform: 'android' })))
    }),
  )
  it.effect('renders overlay slot content inside the picture frame', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LiveScreen, props, {
        slots: h => ({ overlay: h.div.attr('data-test-overlay', '') }),
      })
      s.expect(Locator.inside(Locator.attr('data-live-frame'), Locator.attr('data-test-overlay'))).toExist()
      s.expectMount(LiveScreenMount(mountArgs()))
    }),
  )
})

describe('LiveScreen story', () => {
  it.effect('keeps the latest state and restarts its mount when Reconnect is pressed', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(LiveScreen, props)
      expect(s.model).toEqual({ state: initialLiveScreenState, generation: 0 })
      expect(s.subscriptions).toEqual([])
      s.send(LiveScreenMessage.ChangedState({ state: streamingState() }))
      expect(s.model.state).toEqual(streamingState())
      s.send(LiveScreenMessage.ClickedReconnect())
      expect(s.model).toEqual({ state: initialLiveScreenState, generation: 1 })
    }),
  )

  it.effect('uses the last intersection entry of a batch for visibility', () =>
    Effect.gen(function* () {
      let nextHandle = 0
      const scheduled: Array<number> = []
      const cleared: Array<number> = []
      const fakeWindow = {
        setTimeout: (_callback: () => void, _milliseconds: number) => {
          nextHandle += 1
          scheduled.push(nextHandle)
          return nextHandle
        },
        clearTimeout: (handle: number) => {
          cleared.push(handle)
        },
        requestAnimationFrame: (_callback: () => void) => {
          nextHandle += 1
          scheduled.push(nextHandle)
          return nextHandle
        },
        cancelAnimationFrame: (handle: number) => {
          cleared.push(handle)
        },
      }
      let intersectionCallback: ((entries: ReadonlyArray<{ readonly isIntersecting?: boolean }>) => void) | null = null
      class FakeIntersectionObserver {
        constructor(callback: (entries: ReadonlyArray<{ readonly isIntersecting?: boolean }>) => void) {
          intersectionCallback = callback
        }
        observe() {}
        disconnect() {}
      }
      const noop = () => {}
      const doc = {
        visibilityState: 'visible',
        defaultView: {
          getComputedStyle: () => ({ paddingLeft: '0', paddingRight: '0', paddingTop: '0', paddingBottom: '0' }),
          addEventListener: noop,
          removeEventListener: noop,
        },
        addEventListener: noop,
        removeEventListener: noop,
      }
      const rect = { left: 0, top: 0, width: 200, height: 400, right: 200, bottom: 400 }
      const host = { clientWidth: 200, clientHeight: 400, getBoundingClientRect: () => rect }
      const frame = { parentElement: host, style: {} as Record<string, string>, getBoundingClientRect: () => rect }
      // SAFETY: the mount reads only these members from its canvas node; no browser DOM exists in a node test.
      const canvas = {
        parentElement: frame,
        ownerDocument: doc,
        style: {} as Record<string, string>,
        width: 0,
        height: 0,
        addEventListener: noop,
        removeEventListener: noop,
        focus: noop,
        setPointerCapture: noop,
        releasePointerCapture: noop,
        hasPointerCapture: () => false,
        getContext: () => null,
      } as unknown as HTMLCanvasElement
      // SAFETY: the browser globals installed for this test are restored in the ensuring step below.
      const holder = globalThis as { window?: unknown; IntersectionObserver?: unknown; ResizeObserver?: unknown }
      const hadWindow = Object.hasOwn(globalThis, 'window')
      const previousWindow = holder.window
      const hadIntersectionObserver = Object.hasOwn(globalThis, 'IntersectionObserver')
      const previousIntersectionObserver = holder.IntersectionObserver
      const hadResizeObserver = Object.hasOwn(globalThis, 'ResizeObserver')
      const previousResizeObserver = holder.ResizeObserver
      holder.window = fakeWindow
      holder.IntersectionObserver = FakeIntersectionObserver
      holder.ResizeObserver = undefined
      const args = {
        threadId: 'thread-1',
        deviceId: 'device-1',
        platform: 'ios' as const,
        generation: 0,
        onPictureSource: null,
        onInputControl: null,
      }
      const client = makeFakeKernelClient([answerOperation(deviceCockpitLiveTicket, () => Effect.never)])
      const run = mountRun<typeof args, LiveScreenState, HTMLCanvasElement>(LiveScreenMount(args))
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(run(canvas, args, Stream.never, () => Effect.void))
          for (let index = 0; index < 50 && (intersectionCallback === null || scheduled.length === 0); index += 1) {
            yield* Effect.yieldNow
          }
          expect(intersectionCallback).not.toBeNull()
          expect(scheduled.length).toBeGreaterThan(0)
          if (intersectionCallback !== null) {
            intersectionCallback([{ isIntersecting: true }, { isIntersecting: false }])
          }
          expect(cleared).toContain(scheduled[0])
        }).pipe(Effect.provide(client.layer)),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (hadWindow) holder.window = previousWindow
            else delete holder.window
            if (hadIntersectionObserver) holder.IntersectionObserver = previousIntersectionObserver
            else delete holder.IntersectionObserver
            if (hadResizeObserver) holder.ResizeObserver = previousResizeObserver
            else delete holder.ResizeObserver
          }),
        ),
      )
    }),
  )
})
