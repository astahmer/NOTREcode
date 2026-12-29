import { describe, expect, it } from '@effect/vitest'
import { Clock, Deferred, Duration, Effect, Fiber, Ref, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { LIVE_STREAM_MAX_MS, LIVE_TICKET_TTL_MS, decodeLiveFrameChunk } from '../../src/domain/device-live.ts'
import type { DeviceCockpitState } from '../../src/domain/device-state.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'
import { DeviceToolFailureCodeValues } from '../../src/domain/device-tools.ts'
import { FAKE_LIVE_FRAME_INTERVAL_MS, FAKE_LIVE_HEIGHT, FAKE_LIVE_WIDTH, fakeLiveJpegFixture } from '../support/fake-live-fixture.ts'
import type { FakeDeviceServiceShape } from '../support/fake-device-service.ts'
import { makeFakeDeviceService } from '../support/fake-device-service.ts'

const parseTagOf = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && '_tag' in value && typeof value._tag === 'string' ? value._tag : undefined

const parseReasonOf = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && 'reason' in value && typeof value.reason === 'string' ? value.reason : undefined

const parseCodeOf = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string' ? value.code : undefined

const thread = 'thread-1'
const iosPhone = asDeviceId('fake-ios-phone')
const iosTablet = asDeviceId('fake-ios-tablet')
const androidAvd = asDeviceId('Demo Pixel AVD')

const enabledService = () =>
  Effect.gen(function* () {
    const service = yield* makeFakeDeviceService()
    yield* service.saveSettings({ useDevices: true })
    yield* service.refresh

    return service
  })

const openIos = (service: FakeDeviceServiceShape) => service.open({ threadId: thread, deviceId: iosPhone, platform: 'ios', openedBy: 'person' })

const collectLive = <E>(stream: Stream.Stream<Uint8Array, E>, count: number) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Stream.runCollect(Stream.take(stream, count)))
    for (let index = 0; index < count; index += 1) {
      yield* TestClock.adjust(Duration.millis(FAKE_LIVE_FRAME_INTERVAL_MS + 1))
    }

    return Array.from(yield* Fiber.join(fiber))
  })

const framesOf = (chunks: ReadonlyArray<Uint8Array>) => {
  let rest: Uint8Array = new Uint8Array(0)
  const frames = []
  for (const chunk of chunks) {
    const step = decodeLiveFrameChunk(rest, chunk)
    expect(step.error).toBeNull()
    frames.push(...step.frames)
    rest = step.rest
  }
  expect(rest.length).toBe(0)
  return frames
}

describe('FakeDeviceService', () => {
  it.effect('starts off with five invented devices waiting behind the switch', () =>
    Effect.gen(function* () {
      const service = yield* makeFakeDeviceService()
      const initial = yield* service.state
      expect(initial.service).toEqual({ state: 'disabled', detail: null })
      expect(initial.devices).toEqual([])
      expect(initial.tools).toEqual({ hub: { _tag: 'missing' }, agent: { _tag: 'missing' }, androidPhoneHelper: { _tag: 'missing' } })
      expect(yield* service.readSettings).toEqual({
        useDevices: false,
        agentAccess: false,
        projectAgentAccess: {},
        autoShowFloating: true,
        onboardingCompleted: false,
      })
      expect(yield* service.status).toEqual({ state: 'off' })
      yield* service.saveSettings({ useDevices: true })
      expect((yield* service.state).service).toEqual({ state: 'idle', detail: null })
      const ready = yield* service.refresh
      expect(ready.service).toEqual({ state: 'ready', detail: null })
      expect(ready.platforms).toEqual({
        ios: { available: true, reason: null, listIncomplete: false },
        android: { available: true, reason: null, listIncomplete: false },
      })
      expect(ready.devices.filter(device => device.platform === 'ios')).toHaveLength(3)
      expect(ready.devices.filter(device => device.platform === 'android')).toHaveLength(2)
      expect(ready.devices.filter(device => device.platform === 'android' && device.physical)).toHaveLength(1)
      expect(ready.devices.filter(device => device.platform === 'android' && !device.physical && !device.booted)[0]?.id).toBe(androidAvd)
    }),
  )

  it.effect('pushes the current state and then every change on the state stream', () =>
    Effect.gen(function* () {
      const service = yield* makeFakeDeviceService()
      const seen = yield* Ref.make<ReadonlyArray<number>>([])
      const fiber = yield* Effect.forkChild(Stream.runForEach(service.watchState, state => Ref.update(seen, revisions => [...revisions, state.revision])))
      yield* Effect.yieldNow
      yield* service.saveSettings({ useDevices: true })
      yield* Effect.yieldNow
      yield* Fiber.interrupt(fiber)
      const revisions = yield* Ref.get(seen)
      expect(revisions[0]).toBe(0)
      expect(revisions.at(-1)).toBeGreaterThan(0)
    }),
  )

  it.effect('opens and closes a booted iOS simulator without powering it off, then shuts it down', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      const session = yield* openIos(service)
      expect(session).toMatchObject({ threadId: thread, deviceId: iosPhone, platform: 'ios', openedBy: 'person' })
      expect((yield* service.state).sessions).toHaveLength(1)
      const closed = yield* service.close({ threadId: thread, deviceId: iosPhone })
      expect(closed).toEqual({ closedSessions: 1, poweredOff: false })
      expect((yield* service.state).sessions).toHaveLength(0)
      const stillBooted = (yield* service.refresh).devices.find(device => device.id === iosPhone)
      expect(stillBooted?.booted).toBe(true)
      yield* openIos(service)
      const poweredOff = yield* service.close({ threadId: thread, deviceId: iosPhone, shutdown: true })
      expect(poweredOff).toEqual({ closedSessions: 1, poweredOff: true })
      expect((yield* service.refresh).devices.find(device => device.id === iosPhone)?.booted).toBe(false)
    }),
  )

  it.effect('keeps openedAt only for the same opener on a running device and sets a new time for a new opener or an outside quit', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      const input = { threadId: thread, deviceId: iosPhone, platform: 'ios' as const, openedBy: 'agent' as const }
      const first = yield* service.open(input)
      yield* TestClock.adjust(Duration.millis(50))
      const same = yield* service.open(input)
      expect(same.openedAt).toBe(first.openedAt)
      yield* TestClock.adjust(Duration.millis(50))
      const person = yield* service.open({ ...input, openedBy: 'person' })
      expect(person.openedAt).not.toBe(first.openedAt)
      yield* TestClock.adjust(Duration.millis(50))
      const agentAgain = yield* service.open(input)
      expect(agentAgain.openedAt).not.toBe(person.openedAt)
      yield* TestClock.adjust(Duration.millis(50))
      yield* service.setDeviceBooted(iosPhone, false)
      const afterQuit = yield* service.open(input)
      expect(afterQuit.openedAt).not.toBe(agentAgain.openedAt)
      expect((yield* service.state).devices.find(device => device.id === iosPhone)?.booted).toBe(true)
    }),
  )

  it.effect('starts a stopped Android AVD with a controllable delay and keeps openedAs when its id becomes a serial', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* service.setStartBehavior({ delayMs: 5000 })
      const opening = yield* Effect.forkChild(service.open({ threadId: thread, deviceId: androidAvd, platform: 'android', openedBy: 'person' }))
      yield* TestClock.adjust(Duration.millis(100))
      const starting = (yield* service.state).starting
      expect(starting).toEqual([{ threadId: thread, deviceId: androidAvd, platform: 'android', name: 'Demo Pixel AVD' }])
      yield* TestClock.adjust(Duration.millis(5000))
      const session = yield* Fiber.join(opening)
      expect(session.deviceId).toBe('emulator-5554')
      expect(session.openedAs).toBe(androidAvd)
      expect((yield* service.state).starting).toEqual([])
      expect((yield* service.state).devices.find(device => device.platform === 'android' && !device.physical)?.id).toBe('emulator-5554')
      const result = yield* service.shutDown({ deviceId: asDeviceId('emulator-5554'), platform: 'android' })
      expect(result).toEqual({ poweredOff: true })
      const after = yield* service.refresh
      expect(after.sessions).toEqual([])
      expect(after.devices.find(device => device.platform === 'android' && !device.physical)?.id).toBe(androidAvd)
    }),
  )

  it.effect('fails a start without a session and clears the starting list', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* service.setStartBehavior({ failure: 'no space left' })
      const error = yield* Effect.flip(service.open({ threadId: thread, deviceId: iosTablet, platform: 'ios', openedBy: 'person' }))
      expect(parseTagOf(error)).toBe('DeviceBootFailed')
      expect(error.message).toContain('no space left')
      const state = yield* service.state
      expect(state.starting).toEqual([])
      expect(state.sessions).toEqual([])
    }),
  )

  it.effect('publishes no state without the device between starting and opening on a successful start', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* service.setStartBehavior({ delayMs: 1000 })
      const seen = yield* Ref.make<ReadonlyArray<DeviceCockpitState>>([])
      const watcher = yield* Effect.forkChild(Stream.runForEach(service.watchState, state => Ref.update(seen, states => [...states, state])))
      yield* Effect.yieldNow
      const opening = yield* Effect.forkChild(service.open({ threadId: thread, deviceId: iosTablet, platform: 'ios', openedBy: 'person' }))
      yield* TestClock.adjust(Duration.millis(100))
      yield* TestClock.adjust(Duration.millis(1000))
      yield* Fiber.join(opening)
      yield* Effect.yieldNow
      yield* Fiber.interrupt(watcher)
      const states = yield* Ref.get(seen)
      const firstStarting = states.findIndex(state => state.starting.some(entry => entry.deviceId === iosTablet))
      const firstOpen = states.findIndex(state => state.sessions.some(session => session.deviceId === iosTablet))
      expect(firstStarting).toBeGreaterThanOrEqual(0)
      expect(firstOpen).toBeGreaterThan(firstStarting)
      const between = states.slice(firstStarting, firstOpen + 1)
      expect(
        between.every(state => state.starting.some(entry => entry.deviceId === iosTablet) || state.sessions.some(session => session.deviceId === iosTablet)),
      ).toBe(true)
      const final = states[firstOpen]
      expect(final?.starting).toEqual([])
      expect(final?.sessions.some(session => session.deviceId === iosTablet)).toBe(true)
    }),
  )

  it.effect('keeps sessions and the device booted when a stop fails, then closes on retry', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* openIos(service)
      yield* service.setStopBehavior({ failure: 'busy' })
      const error = yield* Effect.flip(service.close({ threadId: thread, deviceId: iosPhone, shutdown: true }))
      expect(error.message).toContain('busy')
      expect((yield* service.state).sessions).toHaveLength(1)
      expect((yield* service.state).devices.find(device => device.id === iosPhone)?.booted).toBe(true)
      yield* service.setStopBehavior({ failure: null })
      expect(yield* service.close({ threadId: thread, deviceId: iosPhone, shutdown: true })).toEqual({ closedSessions: 1, poweredOff: true })
    }),
  )

  it.effect('changes detail through typed actions and records them', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* openIos(service)
      const changed = yield* service.action({ threadId: thread, deviceId: iosPhone, action: { _tag: 'setAppearance', value: 'dark' } })
      expect(changed.appearance).toBe('dark')
      expect((yield* service.action({ threadId: thread, deviceId: iosPhone, action: { _tag: 'setTextSize', value: 'large' } })).textSize).toBe('large')
      expect(
        (yield* service.action({ threadId: thread, deviceId: iosPhone, action: { _tag: 'setToggle', setting: 'reduceMotion', value: true } })).reduceMotion,
      ).toBe(true)
      expect((yield* service.action({ threadId: thread, deviceId: iosPhone, action: { _tag: 'setLiquidGlass', value: 'tinted' } })).liquidGlass).toBe('tinted')
      expect((yield* service.action({ threadId: thread, deviceId: iosPhone, action: { _tag: 'setColorFilter', value: 'grayscale' } })).colorFilter).toBe(
        'grayscale',
      )
      expect(
        (yield* service.action({ threadId: thread, deviceId: iosPhone, action: { _tag: 'setLocation', latitude: 51.5, longitude: -0.1 } })).location,
      ).toEqual({ latitude: 51.5, longitude: -0.1 })
      const launched = yield* service.action({ threadId: thread, deviceId: iosPhone, action: { _tag: 'launchApp', appId: 'com.fake.app' } })
      expect(launched.foregroundApp).toBe('com.fake.app')
      const terminated = yield* service.action({ threadId: thread, deviceId: iosPhone, action: { _tag: 'terminateApp', appId: 'com.fake.app' } })
      expect(terminated.foregroundApp).toBeNull()
      expect((yield* service.recordedActions).length).toBe(8)
      yield* service.open({ threadId: thread, deviceId: asDeviceId('FAKE-ANDROID-PHONE-01'), platform: 'android', openedBy: 'person' })
      const error = yield* Effect.flip(
        service.action({
          threadId: thread,
          deviceId: asDeviceId('FAKE-ANDROID-PHONE-01'),
          action: { _tag: 'sendPush', appId: 'com.fake.app', payload: 'hi' },
        }),
      )
      expect(parseTagOf(error)).toBe('DeviceActionUnavailable')
      const detail = yield* service.detail({ threadId: thread, deviceId: asDeviceId('FAKE-ANDROID-PHONE-01') })
      expect(detail.platform).toBe('android')
    }),
  )

  it.effect('serves a real H.264 test pattern and a JPEG fallback with a screen frame', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* openIos(service)
      const ticket = yield* service.liveTicket({ threadId: thread, deviceId: iosPhone, media: 'h264' })
      const chunks = yield* collectLive(service.liveVideo(ticket.ticket), 18)
      const frames = framesOf(chunks)
      expect(frames.slice(0, 4).map(frame => frame._tag)).toEqual(['screen', 'decoder', 'key', 'delta'])
      expect(frames.filter(frame => frame._tag === 'decoder')).toHaveLength(2)
      expect(frames[0]).toMatchObject({ screen: { width: FAKE_LIVE_WIDTH, height: FAKE_LIVE_HEIGHT, orientation: 'portrait', quarterTurns: 0 } })
      expect(frames[1]).toMatchObject({ decoder: { codec: 'avc1.42C01F' } })
      const jpegTicket = yield* service.liveTicket({ threadId: thread, deviceId: iosPhone, media: 'jpeg' })
      const jpegFrames = framesOf(yield* collectLive(service.liveVideo(jpegTicket.ticket), 2))
      expect(jpegFrames.map(frame => frame._tag)).toEqual(['screen', 'jpeg'])
      const jpeg = jpegFrames[1]
      expect(jpeg?._tag).toBe('jpeg')
      if (jpeg?._tag === 'jpeg') {
        expect(Array.from(jpeg.payload)).toEqual(Array.from(fakeLiveJpegFixture))
      }
    }),
  )

  it.effect('refuses an expired or unknown live ticket and releases a viewer’s held input when it ends', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* openIos(service)
      const ticket = yield* service.liveTicket({ threadId: thread, deviceId: iosPhone, media: 'h264' })
      yield* service.liveInput({
        viewerId: ticket.viewerId,
        batchSeq: 0,
        events: [
          { _tag: 'pointer', action: 'begin', x: 0.1, y: 0.2 },
          { _tag: 'pointer', action: 'move', x: 0.3, y: 0.4 },
          { _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
        ],
      })
      expect((yield* service.recordedInputBatches)[0]?.events).toHaveLength(3)
      const stale = yield* Effect.flip(service.liveInput({ viewerId: ticket.viewerId, batchSeq: 0, events: [] }))
      expect(parseTagOf(stale)).toBe('LiveInputRefused')
      expect(parseReasonOf(stale)).toBe('stale-batch')
      yield* service.endViewer(ticket.viewerId)
      const releases = yield* service.recordedInputReleases
      expect(releases).toEqual([
        {
          viewerId: ticket.viewerId,
          events: [
            { _tag: 'pointer', action: 'end', x: 0.3, y: 0.4 },
            { _tag: 'key', action: 'up', code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
          ],
        },
      ])
      const ended = yield* Effect.flip(service.liveInput({ viewerId: ticket.viewerId, batchSeq: 1, events: [] }))
      expect(parseTagOf(ended)).toBe('LiveInputRefused')
      expect(parseReasonOf(ended)).toBe('viewer-ended')
      const expiredTicket = yield* service.liveTicket({ threadId: thread, deviceId: iosPhone, media: 'h264' })
      yield* TestClock.adjust(Duration.millis(LIVE_TICKET_TTL_MS + 1))
      const expired = yield* Effect.flip(Stream.runCollect(Stream.take(service.liveVideo(expiredTicket.ticket), 1)))
      expect(parseTagOf(expired)).toBe('LiveTicketRefused')
      expect(parseReasonOf(expired)).toBe('expired')
      const unknown = yield* Effect.flip(Stream.runCollect(Stream.take(service.liveVideo('not-a-ticket'), 1)))
      expect(parseTagOf(unknown)).toBe('LiveTicketRefused')
      expect(parseReasonOf(unknown)).toBe('unknown')
    }),
  )

  it.effect('releases held input when a live stream stops and ends the stream at its maximum lifetime', () =>
    Effect.gen(function* () {
      const service = yield* makeFakeDeviceService({ maxStreamMs: 100 })
      yield* service.saveSettings({ useDevices: true })
      yield* service.refresh
      yield* openIos(service)
      const heldTicket = yield* service.liveTicket({ threadId: thread, deviceId: iosPhone, media: 'h264' })
      const watcher = yield* Effect.forkChild(Stream.runCollect(Stream.take(service.liveVideo(heldTicket.ticket), 1)))
      yield* Effect.yieldNow
      yield* service.liveInput({
        viewerId: heldTicket.viewerId,
        batchSeq: 0,
        events: [
          { _tag: 'pointer', action: 'begin', x: 0.7, y: 0.8 },
          { _tag: 'key', action: 'down', code: 'KeyZ', key: 'z', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
        ],
      })
      yield* TestClock.adjust(Duration.millis(FAKE_LIVE_FRAME_INTERVAL_MS + 1))
      yield* Fiber.join(watcher)
      const releases = yield* service.recordedInputReleases
      expect(releases.at(-1)).toEqual({
        viewerId: heldTicket.viewerId,
        events: [
          { _tag: 'pointer', action: 'end', x: 0.7, y: 0.8 },
          { _tag: 'key', action: 'up', code: 'KeyZ', key: 'z', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
        ],
      })
      const lifetimeTicket = yield* service.liveTicket({ threadId: thread, deviceId: iosPhone, media: 'h264' })
      const collecting = yield* Effect.forkChild(Stream.runCollect(service.liveVideo(lifetimeTicket.ticket)))
      yield* Effect.yieldNow
      yield* TestClock.adjust(Duration.millis(LIVE_STREAM_MAX_MS + 1000))
      const frames = framesOf(Array.from(yield* Fiber.join(collecting)))
      expect(frames[0]?._tag).toBe('screen')
      expect(frames.at(-1)).toMatchObject({ _tag: 'end', reason: 'max-lifetime' })
    }),
  )

  it.effect('installs each outside tool with controllable delay, failure codes and a second-call no-op', () =>
    Effect.gen(function* () {
      const service = yield* makeFakeDeviceService()
      expect((yield* service.tools.plan).tools.map(tool => tool.installed)).toEqual([false, false, false])
      for (const code of DeviceToolFailureCodeValues) {
        yield* service.tools.setInstallBehavior({ failure: code })
        const error = yield* Effect.flip(service.tools.install('hub'))
        expect(parseTagOf(error)).toBe('DeviceToolInstallFailed')
        expect(parseCodeOf(error)).toBe(code)
        expect((yield* service.state).tools.hub._tag).toBe('failed')
      }
      yield* service.tools.setInstallBehavior({ failure: null, delayMs: 5000 })
      const installing = yield* Effect.forkChild(service.tools.install('hub'))
      yield* TestClock.adjust(Duration.millis(10))
      expect((yield* service.state).tools.hub).toMatchObject({ _tag: 'installing', percent: 10 })
      expect(yield* service.tools.cancel('hub')).toEqual({ cancelled: true })
      const cancelled = yield* Effect.flip(Fiber.join(installing))
      expect(parseTagOf(cancelled)).toBe('DeviceToolInstallFailed')
      expect(parseCodeOf(cancelled)).toBe('cancelled')
      yield* service.tools.setInstallBehavior({ delayMs: 0 })
      expect(yield* service.tools.install('hub')).toEqual({ tool: 'hub', alreadyInstalled: false })
      expect((yield* service.state).tools.hub).toEqual({ _tag: 'installed' })
      expect(yield* service.tools.install('hub')).toEqual({ tool: 'hub', alreadyInstalled: true })
      expect((yield* service.tools.plan).tools.find(tool => tool.name === 'hub')?.installed).toBe(true)
      expect(yield* service.tools.entryPath('hub')).toContain('cli.mjs')
    }),
  )

  it.effect('ends agent commands for a thread, a device, all and when agent access goes off', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      const command = yield* service.agentCommands.create({ threadId: thread, deviceId: iosPhone, platform: 'ios' })
      expect(command.command.startsWith('/')).toBe(true)
      expect(yield* service.agentCommands.created).toHaveLength(1)
      yield* service.saveSettings({ agentAccess: true })
      yield* service.agentCommands.endForDevice(iosPhone)
      expect((yield* service.agentCommands.ended).at(-1)).toMatchObject({ command: command.command, reason: 'device' })
      const another = yield* service.agentCommands.create({ threadId: thread, deviceId: iosPhone, platform: 'ios' })
      yield* service.agentCommands.endForThread(thread)
      expect((yield* service.agentCommands.ended).at(-1)).toMatchObject({ command: another.command, reason: 'thread' })
      const last = yield* service.agentCommands.create({ threadId: thread, deviceId: iosPhone, platform: 'ios' })
      yield* service.saveSettings({ agentAccess: false })
      expect((yield* service.agentCommands.ended).at(-1)).toMatchObject({ command: last.command, reason: 'all' })
      yield* service.saveSettings({ agentAccess: true })
      yield* openIos(service)
      const closedSession = yield* service.agentCommands.create({ threadId: thread, deviceId: iosPhone, platform: 'ios' })
      yield* service.close({ threadId: thread, deviceId: iosPhone })
      expect((yield* service.agentCommands.ended).at(-1)).toMatchObject({ command: closedSession.command, reason: 'session' })
      yield* openIos(service)
      const closedDevice = yield* service.agentCommands.create({ threadId: thread, deviceId: iosPhone, platform: 'ios' })
      yield* service.shutDown({ deviceId: iosPhone, platform: 'ios' })
      expect((yield* service.agentCommands.ended).at(-1)).toMatchObject({ command: closedDevice.command, reason: 'device' })
    }),
  )

  it.effect('publishes a new state revision after every accepted settings save', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* service.saveSettings({ agentAccess: true })
      const seen = yield* Ref.make<ReadonlyArray<number>>([])
      const fiber = yield* Effect.forkChild(Stream.runForEach(service.watchState, state => Ref.update(seen, revisions => [...revisions, state.revision])))
      yield* Effect.yieldNow
      const first = (yield* service.state).revision
      yield* service.saveSettings({ autoShowFloating: false })
      yield* Effect.yieldNow
      const second = (yield* service.state).revision
      expect(second).toBeGreaterThan(first)
      yield* service.saveSettings({ projectAgentAccess: { '/work/a': true } })
      yield* Effect.yieldNow
      const third = (yield* service.state).revision
      expect(third).toBeGreaterThan(second)
      yield* Fiber.interrupt(fiber)
      const revisions = yield* Ref.get(seen)
      expect(revisions).toContain(second)
      expect(revisions).toContain(third)
    }),
  )

  it.effect('clears a pending start when the opening fiber is interrupted', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* service.setStartBehavior({ delayMs: 5000 })
      const fiber = yield* Effect.forkChild(service.open({ threadId: thread, deviceId: iosTablet, platform: 'ios', openedBy: 'person' }))
      yield* TestClock.adjust(Duration.millis(100))
      expect((yield* service.state).starting).toHaveLength(1)
      yield* Fiber.interrupt(fiber)
      const state = yield* service.state
      expect(state.starting).toEqual([])
      expect(state.sessions).toEqual([])
      expect((yield* service.refresh).devices.find(device => device.id === iosTablet)?.booted).toBe(false)
    }),
  )

  it.effect('clears starting when open is interrupted after boot and before the final publish', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* service.setStartBehavior({ delayMs: 1000 })
      const clock = yield* Clock.Clock
      const reached = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      let timeReads = 0
      const gatedClock: Clock.Clock = {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeMillis: Effect.suspend(() => {
          timeReads += 1
          if (timeReads === 2) {
            return Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(gate)), Effect.andThen(clock.currentTimeMillis))
          }
          return clock.currentTimeMillis
        }),
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: duration => clock.sleep(duration),
      }
      const opening = yield* Effect.forkChild(
        service.open({ threadId: thread, deviceId: iosTablet, platform: 'ios', openedBy: 'person' }).pipe(Effect.provideService(Clock.Clock, gatedClock)),
      )
      yield* TestClock.adjust(Duration.millis(100))
      expect((yield* service.state).starting).toHaveLength(1)
      yield* TestClock.adjust(Duration.millis(1000))
      yield* Deferred.await(reached)
      expect((yield* service.state).starting).toHaveLength(1)
      yield* Fiber.interrupt(opening)
      const state = yield* service.state
      expect(state.starting).toEqual([])
      expect(state.sessions).toEqual([])
    }),
  )

  it.effect('clears a pending tool install when the install fiber is interrupted', () =>
    Effect.gen(function* () {
      const service = yield* makeFakeDeviceService()
      yield* service.tools.setInstallBehavior({ delayMs: 5000 })
      const fiber = yield* Effect.forkChild(service.tools.install('hub'))
      yield* TestClock.adjust(Duration.millis(10))
      expect((yield* service.state).tools.hub._tag).toBe('installing')
      yield* Fiber.interrupt(fiber)
      const progress = (yield* service.state).tools.hub
      expect(progress._tag).toBe('failed')
      if (progress._tag === 'failed') {
        expect(progress.code).toBe('cancelled')
      }
      yield* service.tools.setInstallBehavior({ delayMs: 0 })
      expect(yield* service.tools.install('hub')).toEqual({ tool: 'hub', alreadyInstalled: false })
    }),
  )

  it.effect('clears devices, sessions, viewers, held input and agent commands when devices go off', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* service.saveSettings({ agentAccess: true })
      yield* openIos(service)
      const ticket = yield* service.liveTicket({ threadId: thread, deviceId: iosPhone, media: 'h264' })
      yield* service.liveInput({
        viewerId: ticket.viewerId,
        batchSeq: 0,
        events: [
          { _tag: 'pointer', action: 'begin', x: 0.2, y: 0.3 },
          { _tag: 'key', action: 'down', code: 'KeyQ', key: 'q', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
        ],
      })
      yield* service.agentCommands.create({ threadId: thread, deviceId: iosPhone, platform: 'ios' })
      yield* service.saveSettings({ useDevices: false })
      const state = yield* service.state
      expect(state.service.state).toBe('disabled')
      expect(state.devices).toEqual([])
      expect(state.sessions).toEqual([])
      expect((yield* service.recordedInputReleases).at(-1)).toEqual({
        viewerId: ticket.viewerId,
        events: [
          { _tag: 'pointer', action: 'end', x: 0.2, y: 0.3 },
          { _tag: 'key', action: 'up', code: 'KeyQ', key: 'q', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
        ],
      })
      expect((yield* service.agentCommands.ended).at(-1)).toMatchObject({ reason: 'all' })
      const input = yield* Effect.flip(service.liveInput({ viewerId: ticket.viewerId, batchSeq: 1, events: [] }))
      expect(parseTagOf(input)).toBe('DevicesOff')
    }),
  )

  it.effect('keeps a physical phone’s session when shut down, and keeps an iOS session when stopping fails', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      const physical = asDeviceId('FAKE-ANDROID-PHONE-01')
      yield* service.open({ threadId: thread, deviceId: physical, platform: 'android', openedBy: 'person' })
      yield* service.agentCommands.create({ threadId: thread, deviceId: physical, platform: 'android' })
      const physicalError = yield* Effect.flip(service.shutDown({ deviceId: physical, platform: 'android' }))
      expect(parseTagOf(physicalError)).toBe('DeviceOperationFailed')
      const afterPhysical = yield* service.state
      expect(afterPhysical.sessions).toHaveLength(1)
      expect(afterPhysical.devices.find(device => device.id === physical)?.booted).toBe(true)
      expect((yield* service.agentCommands.ended).some(entry => entry.deviceId === physical)).toBe(false)

      yield* openIos(service)
      yield* service.agentCommands.create({ threadId: thread, deviceId: iosPhone, platform: 'ios' })
      yield* service.setStopBehavior({ failure: 'busy' })
      const stopError = yield* Effect.flip(service.shutDown({ deviceId: iosPhone, platform: 'ios' }))
      expect(parseTagOf(stopError)).toBe('DeviceOperationFailed')
      const afterStop = yield* service.state
      expect(afterStop.sessions.some(session => session.deviceId === iosPhone)).toBe(true)
      expect(afterStop.devices.find(device => device.id === iosPhone)?.booted).toBe(true)
    }),
  )

  it.effect('refuses a close with shutdown that includes a physical phone before stopping any device', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      const physical = asDeviceId('FAKE-ANDROID-PHONE-01')
      yield* openIos(service)
      yield* service.open({ threadId: thread, deviceId: physical, platform: 'android', openedBy: 'person' })
      const error = yield* Effect.flip(service.close({ threadId: thread, shutdown: true }))
      expect(parseTagOf(error)).toBe('DeviceOperationFailed')
      expect((yield* service.state).sessions).toHaveLength(2)
      expect((yield* service.refresh).devices.find(device => device.id === iosPhone)?.booted).toBe(true)
      expect((yield* service.refresh).devices.find(device => device.id === physical)?.booted).toBe(true)
    }),
  )

  it.effect('records openedAs when a second thread opens a running Android emulator by its AVD name', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* service.open({ threadId: 'thread-1', deviceId: androidAvd, platform: 'android', openedBy: 'person' })
      const second = yield* service.open({ threadId: 'thread-2', deviceId: androidAvd, platform: 'android', openedBy: 'agent' })
      expect(second.deviceId).toBe('emulator-5554')
      expect(second.openedAs).toBe(androidAvd)
    }),
  )

  it.effect('opens one live video stream per ticket and refuses a second use while connected', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* openIos(service)
      const ticket = yield* service.liveTicket({ threadId: thread, deviceId: iosPhone, media: 'h264' })
      const first = yield* Effect.forkChild(Stream.runCollect(Stream.take(service.liveVideo(ticket.ticket), 1)))
      yield* Effect.yieldNow
      const second = yield* Effect.flip(Stream.runCollect(Stream.take(service.liveVideo(ticket.ticket), 1)))
      expect(parseTagOf(second)).toBe('LiveTicketRefused')
      expect(parseReasonOf(second)).toBe('used')
      yield* TestClock.adjust(Duration.millis(FAKE_LIVE_FRAME_INTERVAL_MS + 1))
      yield* Fiber.join(first)
    }),
  )

  it.effect('ends an old live stream when its viewer ends and the session reopens before the next frame', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* openIos(service)
      const ticket = yield* service.liveTicket({ threadId: thread, deviceId: iosPhone, media: 'h264' })
      const firstFrame = yield* Deferred.make<void>()
      const collecting = yield* Effect.forkChild(
        Stream.runCollect(
          service.liveVideo(ticket.ticket).pipe(
            Stream.tap(() => Deferred.succeed(firstFrame, undefined).pipe(Effect.asVoid)),
            Stream.take(2),
          ),
        ),
      )
      yield* Deferred.await(firstFrame)
      yield* service.close({ threadId: thread, deviceId: iosPhone })
      yield* openIos(service)
      yield* TestClock.adjust(Duration.millis(FAKE_LIVE_FRAME_INTERVAL_MS + 1))
      const frames = framesOf(Array.from(yield* Fiber.join(collecting)))
      expect(frames.map(frame => frame._tag)).toEqual(['screen', 'end'])
      expect(frames[1]).toMatchObject({ reason: 'device-closed' })
    }),
  )

  it.effect('ends a live stream with devices-off when devices are switched off', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* openIos(service)
      const ticket = yield* service.liveTicket({ threadId: thread, deviceId: iosPhone, media: 'h264' })
      const firstFrame = yield* Deferred.make<void>()
      const collecting = yield* Effect.forkChild(
        Stream.runCollect(
          service.liveVideo(ticket.ticket).pipe(
            Stream.tap(() => Deferred.succeed(firstFrame, undefined).pipe(Effect.asVoid)),
            Stream.take(2),
          ),
        ),
      )
      yield* Deferred.await(firstFrame)
      yield* service.saveSettings({ useDevices: false })
      yield* TestClock.adjust(Duration.millis(FAKE_LIVE_FRAME_INTERVAL_MS + 1))
      const frames = framesOf(Array.from(yield* Fiber.join(collecting)))
      expect(frames.map(frame => frame._tag)).toEqual(['screen', 'end'])
      expect(frames[1]).toMatchObject({ reason: 'devices-off' })
    }),
  )

  it.effect('ends viewers of a plain close and refuses input when the session is gone', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* openIos(service)
      const other = yield* service.open({ threadId: 'thread-2', deviceId: iosPhone, platform: 'ios', openedBy: 'person' })
      expect(other.threadId).toBe('thread-2')
      const ticket = yield* service.liveTicket({ threadId: thread, deviceId: iosPhone, media: 'h264' })
      const otherTicket = yield* service.liveTicket({ threadId: 'thread-2', deviceId: iosPhone, media: 'h264' })
      yield* service.liveInput({
        viewerId: ticket.viewerId,
        batchSeq: 0,
        events: [
          { _tag: 'pointer', action: 'begin', x: 0.3, y: 0.4 },
          { _tag: 'key', action: 'down', code: 'KeyW', key: 'w', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
        ],
      })
      yield* service.liveInput({ viewerId: otherTicket.viewerId, batchSeq: 0, events: [] })
      yield* service.close({ threadId: thread, deviceId: iosPhone })
      const releases = yield* service.recordedInputReleases
      expect(releases.at(-1)).toEqual({
        viewerId: ticket.viewerId,
        events: [
          { _tag: 'pointer', action: 'end', x: 0.3, y: 0.4 },
          { _tag: 'key', action: 'up', code: 'KeyW', key: 'w', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
        ],
      })
      const closedInput = yield* Effect.flip(service.liveInput({ viewerId: ticket.viewerId, batchSeq: 1, events: [] }))
      expect(parseTagOf(closedInput)).toBe('LiveInputRefused')
      expect(yield* service.liveInput({ viewerId: otherTicket.viewerId, batchSeq: 1, events: [] })).toEqual({ batchSeq: 1 })
    }),
  )

  it.effect('ends agent commands only when a saved project choice newly refuses that project', () =>
    Effect.gen(function* () {
      const service = yield* enabledService()
      yield* service.saveSettings({ agentAccess: true, projectAgentAccess: { '/work/a': false } })
      const command = yield* service.agentCommands.create({ threadId: thread, deviceId: iosPhone, platform: 'ios' })
      yield* service.saveSettings({ autoShowFloating: false })
      expect(yield* service.agentCommands.ended).toEqual([])
      yield* service.saveSettings({ projectAgentAccess: { '/work/a': false, '/work/b': false } })
      expect((yield* service.agentCommands.ended).at(-1)).toMatchObject({ command: command.command, reason: 'all' })
    }),
  )
})
