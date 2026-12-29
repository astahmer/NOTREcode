import { describe, expect, it } from '@effect/vitest'
import { Duration, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { decodeLiveFrameChunk } from '../../src/domain/device-live.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'
import { FAKE_LIVE_FRAME_INTERVAL_MS } from '../support/fake-live-fixture.ts'
import { makeFakeDeviceService } from '../support/fake-device-service.ts'

const iosPhone = asDeviceId('fake-ios-phone')

const framesOf = (chunks: ReadonlyArray<Uint8Array>) => {
  let rest: Uint8Array = new Uint8Array(0)
  const frames = []
  for (const chunk of chunks) {
    const step = decodeLiveFrameChunk(rest, chunk)
    expect(step.error).toBeNull()
    frames.push(...step.frames)
    rest = step.rest
  }
  return frames
}

const collectLive = <E>(stream: Stream.Stream<Uint8Array, E>, count: number) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Stream.runCollect(Stream.take(stream, count)))
    for (let index = 0; index < count; index += 1) {
      yield* TestClock.adjust(Duration.millis(FAKE_LIVE_FRAME_INTERVAL_MS + 1))
    }

    return Array.from(yield* Fiber.join(fiber))
  })

describe('fake live orientation', () => {
  it.effect('reports the device orientation in the screen frame and cycles it on a rotate input', () =>
    Effect.gen(function* () {
      const service = yield* makeFakeDeviceService()
      yield* service.saveSettings({ useDevices: true })
      yield* service.refresh
      yield* service.open({ threadId: 'thread-1', deviceId: iosPhone, platform: 'ios', openedBy: 'person' })
      const ticket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: iosPhone, media: 'h264' })
      yield* service.liveInput({ viewerId: ticket.viewerId, batchSeq: 0, events: [{ _tag: 'rotate' }] })
      const frames = framesOf(yield* collectLive(service.liveVideo(ticket.ticket), 4))
      expect(frames.slice(0, 4).map(frame => frame._tag)).toEqual(['screen', 'decoder', 'key', 'delta'])
      expect(frames[0]).toMatchObject({
        screen: { width: 300, height: 650, orientation: 'landscape_left', quarterTurns: 1, inputAvailable: true },
      })
      expect((yield* service.detail({ threadId: 'thread-1', deviceId: iosPhone })).orientation).toBe('landscape_left')
    }),
  )
})
