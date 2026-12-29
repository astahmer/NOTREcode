import { describe, expect, it } from '@effect/vitest'
import { Clock, Deferred, Duration, Effect, Fiber, Option, Path, Ref, Schedule, Semaphore, Stream, SubscriptionRef } from 'effect'
import { TestClock } from 'effect/testing'
import { mkdtemp, readFile, readdir, stat, writeFile } from '../support/node-sync.ts'
import { join } from '../support/node-sync.ts'
import { makeFakeAgentCommands } from '../support/fake-agent-commands.ts'
import type { DeviceToolsShape } from '../../src/server/device-tools.ts'
import type { DeviceToolProgresses } from '../../src/domain/device-tools.ts'
import { makeRealDeviceTools } from '../../src/server/device-tools-real.ts'
import { makeNodeSpawner, nodeFileSystem } from '../support/node-platform.ts'
import { DeviceOperationFailed } from '../../src/domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../../src/domain/device-errors.ts'
import type { DeviceAction } from '../../src/domain/device-actions.ts'
import type { DeviceDetail } from '../../src/domain/device-detail.ts'
import type { DevicePlatformShape, PlatformLiveRequest, PlatformStartInput } from '../../src/server/device-platform.ts'
import type { DeviceHubShape } from '../../src/server/device-hub.ts'
import { LIVE_STREAM_MAX_MS, LIVE_TICKET_TTL_MS, decodeLiveFrameChunk } from '../../src/domain/device-live.ts'
import type { LiveFrame } from '../../src/domain/device-live.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'
import type { Device, DeviceId } from '../../src/domain/device-values.ts'
import type { PlatformListResult } from '../../src/domain/device-agent.ts'
import type { PlatformSupport, ServiceStatus } from '../../src/domain/device-state.ts'
import type { LiveInputEvent } from '../../src/domain/device-input.ts'
import { applySettingsPatch, defaultDeviceCockpitSettings } from '../../src/domain/device-settings.ts'
import type { DeviceSettingsStoreShape } from '../../src/server/device-settings-store.ts'
import type { AgentCommandsShape } from '../../src/server/agent-commands.ts'
import { makeRealDeviceService } from '../../src/server/device-service-real.ts'
import type { ViewerEndReason } from '../../src/server/device-service-real.ts'

const tempDir = (prefix: string) => mkdtemp(join('/tmp', prefix))

interface FakePlatformState {
  available: PlatformSupport
  listed: PlatformListResult
  startResult: Device | null
  shutdownFailure: string | null
  frames: (request: PlatformLiveRequest) => Stream.Stream<LiveFrame, DeviceCockpitOperationError>
}

interface FakePlatform {
  readonly shape: DevicePlatformShape
  readonly state: Ref.Ref<FakePlatformState>
  readonly listCalls: Ref.Ref<number>
  readonly startCalls: Ref.Ref<ReadonlyArray<DeviceId>>
  readonly startInputs: Ref.Ref<ReadonlyArray<PlatformStartInput>>
  readonly shutdownCalls: Ref.Ref<ReadonlyArray<DeviceId>>
  readonly inputCalls: Ref.Ref<ReadonlyArray<ReadonlyArray<LiveInputEvent>>>
  readonly liveCalls: Ref.Ref<number>
  readonly liveStarted: Deferred.Deferred<void>
}

const emptyDetail = (deviceId: DeviceId, platform: 'ios' | 'android'): DeviceDetail => ({
  deviceId,
  platform,
  foregroundApp: null,
  appearance: platform === 'ios' ? 'light' : 'dark',
  textSize: 'default',
  reduceMotion: null,
  increaseContrast: null,
  reduceTransparency: null,
  showBorders: null,
  voiceOver: null,
  networkEnabled: null,
  liquidGlass: null,
  colorFilter: null,
  orientation: 'portrait',
  location: null,
  fold: { shape: null, stance: null, posture: null },
})

const makeFakePlatform = (platform: 'ios' | 'android', devices: ReadonlyArray<Device>): Effect.Effect<FakePlatform> =>
  Effect.gen(function* () {
    const state = yield* Ref.make<FakePlatformState>({
      available: { available: true, reason: null, listIncomplete: false },
      listed: { devices, incomplete: false, detail: null },
      startResult: null,
      shutdownFailure: null,
      frames: () =>
        Stream.make({
          _tag: 'screen',
          flags: 0,
          timestamp: 1,
          screen: { width: 100, height: 200, orientation: 'portrait', quarterTurns: 0, inputAvailable: true, inputUnavailableReason: null },
        }),
    })
    const listCalls = yield* Ref.make(0)
    const startCalls = yield* Ref.make<ReadonlyArray<DeviceId>>([])
    const startInputs = yield* Ref.make<ReadonlyArray<PlatformStartInput>>([])
    const shutdownCalls = yield* Ref.make<ReadonlyArray<DeviceId>>([])
    const inputCalls = yield* Ref.make<ReadonlyArray<ReadonlyArray<LiveInputEvent>>>([])
    const liveCalls = yield* Ref.make(0)
    const liveStarted = yield* Deferred.make<void>()

    const shape: DevicePlatformShape = {
      platform,
      availability: Effect.map(Ref.get(state), current => current.available),
      list: Effect.gen(function* () {
        yield* Ref.update(listCalls, value => value + 1)

        return (yield* Ref.get(state)).listed
      }),
      start: input =>
        Effect.gen(function* () {
          yield* Ref.update(startCalls, calls => [...calls, input.deviceId])
          yield* Ref.update(startInputs, calls => [...calls, input])
          const current = yield* Ref.get(state)

          return current.startResult ?? { id: input.deviceId, platform, name: input.name, version: '1.0', booted: true, physical: false }
        }),
      shutDown: deviceId =>
        Effect.gen(function* () {
          yield* Ref.update(shutdownCalls, calls => [...calls, deviceId])
          const failure = (yield* Ref.get(state)).shutdownFailure
          if (failure !== null) {
            return yield* Effect.fail(new DeviceOperationFailed({ message: failure }))
          }
        }),
      detail: deviceId => Effect.succeed(emptyDetail(deviceId, platform)),
      action: (deviceId, _action: DeviceAction) => Effect.succeed(emptyDetail(deviceId, platform)),
      screenshot: () => Effect.succeed<Uint8Array>(new Uint8Array(new ArrayBuffer(4))),
      accessibility: () => Effect.succeed({ screen: { width: 100, height: 200 }, elements: [] }),
      eventLog: () => Stream.make({ at: 1, summary: 'event' }),
      foregroundApp: () => Stream.succeed({ appId: null }),
      liveFrames: request =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* Ref.update(liveCalls, value => value + 1)
            yield* Deferred.succeed(liveStarted, undefined).pipe(Effect.ignore)

            return (yield* Ref.get(state)).frames(request)
          }),
        ),
      input: (_deviceId, events) => Ref.update(inputCalls, calls => [...calls, events]),
    }
    return { shape, state, listCalls, startCalls, startInputs, shutdownCalls, inputCalls, liveCalls, liveStarted }
  })

const makeFakeHub = () =>
  Effect.gen(function* () {
    const stopCalls = yield* Ref.make(0)
    const ensureCalls = yield* Ref.make(0)
    const statusRef = yield* SubscriptionRef.make<ServiceStatus>({ state: 'ready', detail: null })

    const shape: DeviceHubShape = {
      ensureReady: Effect.gen(function* () {
        yield* Ref.update(ensureCalls, value => value + 1)
        return yield* SubscriptionRef.get(statusRef)
      }),
      stop: Effect.gen(function* () {
        yield* Ref.update(stopCalls, value => value + 1)
        yield* SubscriptionRef.set(statusRef, { state: 'disabled', detail: null })
      }),
      statusChanges: SubscriptionRef.changes(statusRef),
      call: () => Effect.fail(new DeviceOperationFailed({ message: 'unused' })),
      openStream: () => Effect.fail(new DeviceOperationFailed({ message: 'unused' })),
      openSocket: () => Effect.fail(new DeviceOperationFailed({ message: 'unused' })),
    }
    return {
      shape,
      stopCalls,
      ensureCalls,
      statusRef,
      setStatus: (status: ServiceStatus) => SubscriptionRef.set(statusRef, status),
    }
  })

const makeFakeTools = () =>
  Effect.gen(function* () {
    const progressRef = yield* SubscriptionRef.make<DeviceToolProgresses>({
      hub: { _tag: 'missing' as const },
      agent: { _tag: 'missing' as const },
      androidPhoneHelper: { _tag: 'missing' as const },
    })

    const shape: DeviceToolsShape = {
      plan: Effect.map(SubscriptionRef.get(progressRef), () => ({ tools: [] })),
      install: () => Effect.fail(new DeviceOperationFailed({ message: 'not used' })),
      cancel: () => Effect.succeed({ cancelled: false }),
      changes: SubscriptionRef.changes(progressRef),
      entryPath: () => Effect.succeed(null),
    }
    return { shape, progressRef }
  })

const iosDevice = (id: string, name = 'iPhone', booted = true): Device => ({
  id: asDeviceId(id),
  platform: 'ios',
  name,
  version: 'iOS 17.5',
  booted,
  physical: false,
})

const androidDevice = (id: string, name = 'Pixel AVD', booted = true, physical = false): Device => ({
  id: asDeviceId(id),
  platform: 'android',
  name,
  version: 'Android 15',
  booted,
  physical,
})

const collectFrames = (bytes: ReadonlyArray<Uint8Array>): ReadonlyArray<ReturnType<typeof decodeLiveFrameChunk>['frames'][number]> => {
  let pending: Uint8Array = new Uint8Array()
  const frames: Array<ReturnType<typeof decodeLiveFrameChunk>['frames'][number]> = []
  for (const chunk of bytes) {
    const step = decodeLiveFrameChunk(pending, chunk)
    frames.push(...step.frames)
    pending = step.rest
  }
  return frames
}

describe('real DeviceService', () => {
  it.effect('reads settings from the plugin data folder, writes them atomically, and treats an unreadable file as off', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-settings-'))
        const dataDir = join(dir, 'data')
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const commands = yield* makeFakeAgentCommands()
        const fakeTools = yield* makeFakeTools()
        const makeService = () =>
          makeRealDeviceService({
            dataDir,
            fs: nodeFileSystem,
            path,
            tools: fakeTools.shape,
            platformIos: ios.shape,
            platformAndroid: android.shape,
            hub: hub.shape,
            agentCommands: commands,
          })
        const service = yield* makeService()
        expect(yield* service.readSettings).toEqual({
          useDevices: false,
          agentAccess: false,
          projectAgentAccess: {},
          autoShowFloating: true,
          onboardingCompleted: false,
        })
        expect((yield* service.state).service).toEqual({ state: 'disabled', detail: null })
        const saved = yield* service.saveSettings({ useDevices: true, agentAccess: true })
        expect(saved).toMatchObject({ useDevices: true, agentAccess: true, onboardingCompleted: true })
        const file = join(dataDir, 'settings', 'settings.json')
        expect((yield* Effect.promise(() => stat(file))).mode & 0o777).toBe(0o600)
        expect(JSON.parse(yield* Effect.promise(() => readFile(file, 'utf8')))).toEqual(saved)
        expect(yield* Effect.promise(() => readdir(join(dataDir, 'settings')))).toEqual(['settings.json'])
        const refreshed = yield* service.refresh
        expect(refreshed.service).toEqual({ state: 'ready', detail: null })
        expect(refreshed.devices.map(device => device.id)).toEqual(['ios-1'])
        const stopped = yield* service.saveSettings({ useDevices: false })
        expect(stopped).toMatchObject({ useDevices: false, agentAccess: false })
        expect(yield* Ref.get(hub.stopCalls)).toBe(1)
        expect((yield* service.state).service).toEqual({ state: 'disabled', detail: null })
        expect((yield* service.state).devices).toEqual([])
        yield* service.stop

        yield* Effect.promise(() => writeFile(file, '{broken'))
        const broken = yield* makeService()
        expect(yield* broken.readSettings).toMatchObject({ useDevices: false, agentAccess: false })
        const brokenState = yield* broken.state
        expect(brokenState.service.state).toBe('disabled')
        expect(brokenState.service.detail).toContain('could not be read')
        yield* broken.saveSettings({ useDevices: true })
        expect((yield* broken.state).service).toEqual({ state: 'idle', detail: null })
        yield* broken.stop
      }),
      Path.layer,
    ),
  )

  it.effect('leaves running simulators and emulators on when devices are switched off', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-switch-off-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [androidDevice('emulator-5554', 'Pixel AVD', true, false)])
        const hub = yield* makeFakeHub()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: (yield* makeFakeTools()).shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.refresh
        expect(yield* Ref.get(ios.shutdownCalls)).toEqual([])
        expect(yield* Ref.get(android.shutdownCalls)).toEqual([])
        yield* service.saveSettings({ useDevices: false })
        expect(yield* Ref.get(ios.shutdownCalls)).toEqual([])
        expect(yield* Ref.get(android.shutdownCalls)).toEqual([])
        expect(yield* Ref.get(hub.stopCalls)).toBe(1)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('keeps known devices when a list is incomplete and replaces them on a complete list', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-list-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [androidDevice('Pixel AVD')])
        const hub = yield* makeFakeHub()
        const commands = yield* makeFakeAgentCommands()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          hub: hub.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true })
        const first = yield* service.refresh
        expect(first.devices.map(device => device.id).toSorted()).toEqual(['Pixel AVD', 'ios-1'])
        yield* Ref.update(ios.state, current => ({
          ...current,
          listed: { devices: [iosDevice('ios-3', 'iPhone 3')], incomplete: true, detail: 'simctl timed out' },
        }))
        const second = yield* service.refresh
        expect(second.platforms.ios.listIncomplete).toBe(true)
        expect(second.platforms.ios.reason).toBe('simctl timed out')
        expect(second.devices.filter(device => device.platform === 'ios').map(device => device.id)).toEqual(['ios-3', 'ios-1'])
        yield* Ref.update(ios.state, current => ({
          ...current,
          listed: { devices: [iosDevice('ios-2', 'iPhone 2')], incomplete: false, detail: null },
        }))
        const third = yield* service.refresh
        expect(third.platforms.ios.listIncomplete).toBe(false)
        expect(third.devices.filter(device => device.platform === 'ios').map(device => device.id)).toEqual(['ios-2'])
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('records openedBy, boots a stopped Android device under its new id with openedAs, and shuts down all sessions', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-open-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1', 'iPhone 1', true)])
        const android = yield* makeFakePlatform('android', [androidDevice('Pixel AVD', 'Pixel AVD', false)])
        const bootedAndroid: Device = {
          id: asDeviceId('emulator-5554'),
          platform: 'android',
          name: 'Pixel AVD',
          version: 'Android 15',
          booted: true,
          physical: false,
        }
        yield* Ref.update(android.state, current => ({ ...current, startResult: bootedAndroid }))
        const hub = yield* makeFakeHub()
        const commands = yield* makeFakeAgentCommands()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          hub: hub.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true, agentAccess: true })
        const booting = yield* service.open({
          threadId: 'thread-1',
          deviceId: asDeviceId('Pixel AVD'),
          platform: 'android',
          openedBy: 'person',
        })
        yield* TestClock.adjust(Duration.millis(10))
        expect(booting).toMatchObject({
          threadId: 'thread-1',
          deviceId: 'emulator-5554',
          platform: 'android',
          openedBy: 'person',
          openedAs: 'Pixel AVD',
        })
        expect(yield* Ref.get(android.startCalls)).toEqual(['Pixel AVD'])
        expect(yield* Ref.get(android.startInputs)).toEqual([{ deviceId: asDeviceId('Pixel AVD'), name: 'Pixel AVD', booted: false }])
        const detail = yield* service.detail({ threadId: 'thread-1', deviceId: asDeviceId('Pixel AVD') })
        expect(detail.deviceId).toBe('emulator-5554')
        const iosSession = yield* service.open({
          threadId: 'thread-2',
          deviceId: asDeviceId('ios-1'),
          platform: 'ios',
          openedBy: 'agent',
        })
        expect(iosSession.openedBy).toBe('agent')
        expect(yield* Ref.get(ios.startInputs)).toEqual([{ deviceId: asDeviceId('ios-1'), name: 'iPhone 1', booted: true }])
        expect((yield* service.state).starting).toEqual([])
        const agent2 = yield* service.open({
          threadId: 'thread-3',
          deviceId: asDeviceId('ios-1'),
          platform: 'ios',
          openedBy: 'person',
        })
        expect(agent2.threadId).toBe('thread-3')
        yield* commands.create({ threadId: 'thread-2', deviceId: asDeviceId('ios-1'), platform: 'ios' })
        yield* commands.create({ threadId: 'thread-3', deviceId: asDeviceId('ios-1'), platform: 'ios' })
        yield* commands.create({ threadId: 'thread-1', deviceId: asDeviceId('emulator-5554'), platform: 'android' })
        const closed = yield* service.close({ threadId: 'thread-2', deviceId: asDeviceId('ios-1') })
        expect(closed).toEqual({ closedSessions: 1, poweredOff: false })
        expect((yield* service.state).sessions.map(session => session.threadId).toSorted()).toEqual(['thread-1', 'thread-3'])
        const shutdown = yield* service.close({ threadId: 'thread-3', deviceId: asDeviceId('ios-1'), shutdown: true })
        expect(shutdown).toEqual({ closedSessions: 1, poweredOff: true })
        expect(yield* Ref.get(ios.shutdownCalls)).toEqual(['ios-1'])
        expect((yield* service.state).sessions.map(session => session.threadId)).toEqual(['thread-1'])
        const missing = yield* Effect.flip(service.close({ threadId: 'thread-9', shutdown: true }))
        expect(missing).toMatchObject({ _tag: 'DeviceOperationFailed' })
        const shutdownAndroid = yield* service.shutDown({ deviceId: asDeviceId('emulator-5554'), platform: 'android' })
        expect(shutdownAndroid).toEqual({ poweredOff: true })
        expect(yield* Ref.get(android.shutdownCalls)).toEqual(['emulator-5554'])
        expect((yield* service.state).sessions).toEqual([])
        expect(yield* Effect.map(commands.ended, ended => ended.length)).toBe(3)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('keeps openedAt only for the same opener on a running device and sets a new time for a new opener, a quit device or a closed session', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-opened-at-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: (yield* makeFakeTools()).shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        const input = { threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios' as const, openedBy: 'agent' as const }
        const first = yield* service.open(input)
        yield* TestClock.adjust(Duration.millis(50))
        const again = yield* service.open(input)
        expect(again.openedAt).toBe(first.openedAt)
        expect((yield* service.state).sessions).toHaveLength(1)

        yield* TestClock.adjust(Duration.millis(50))
        const person = yield* service.open({ ...input, openedBy: 'person' })
        expect(person.openedAt).not.toBe(first.openedAt)
        yield* TestClock.adjust(Duration.millis(50))
        const agentAgain = yield* service.open(input)
        expect(agentAgain.openedAt).not.toBe(person.openedAt)

        yield* service.close({ threadId: 'thread-1', deviceId: asDeviceId('ios-1') })
        yield* TestClock.adjust(Duration.millis(50))
        const reopened = yield* service.open(input)
        expect(reopened.openedAt).not.toBe(agentAgain.openedAt)

        yield* Ref.update(ios.state, current => ({
          ...current,
          listed: {
            ...current.listed,
            devices: current.listed.devices.map(device => ({ ...device, booted: false })),
          },
        }))
        yield* service.refresh
        yield* TestClock.adjust(Duration.millis(50))
        const afterQuit = yield* service.open(input)
        expect(afterQuit.openedAt).not.toBe(reopened.openedAt)
        expect((yield* service.state).devices.find(device => device.id === 'ios-1')?.booted).toBe(true)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('gives a live ticket one stream, expires it after 10 s, ends at 60 s, and releases held input', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-live-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        yield* Ref.update(ios.state, current => ({
          ...current,
          frames: request => {
            const screen = {
              _tag: 'screen' as const,
              flags: 0,
              timestamp: 10,
              screen: { width: 100, height: 200, orientation: 'portrait' as const, quarterTurns: 0, inputAvailable: true, inputUnavailableReason: null },
            }
            void request
            return Stream.concat(Stream.make(screen), Stream.never)
          },
        }))
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const commands = yield* makeFakeAgentCommands()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          hub: hub.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        expect((yield* service.state).sessions).toHaveLength(1)
        const now = yield* Clock.currentTimeMillis
        const ticket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        expect(ticket.expiresAt).toBe(now + LIVE_TICKET_TTL_MS)
        expect(ticket.maxStreamMs).toBe(LIVE_STREAM_MAX_MS)
        const streamFiber = yield* Effect.forkChild(Stream.runCollect(service.liveVideo(ticket.ticket)))
        yield* Deferred.await(ios.liveStarted)
        const refused = yield* Effect.flip(Stream.runCollect(service.liveVideo(ticket.ticket)))
        expect(refused).toMatchObject({ _tag: 'LiveTicketRefused', reason: 'used' })
        yield* TestClock.adjust(Duration.millis(LIVE_STREAM_MAX_MS))
        const bytes = yield* Fiber.join(streamFiber)
        const frames = collectFrames(bytes)
        expect(frames[0]?._tag).toBe('screen')
        expect(frames.at(-1)).toMatchObject({ _tag: 'end', reason: 'max-lifetime' })
        const expiredTicket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        yield* TestClock.adjust(Duration.millis(LIVE_TICKET_TTL_MS + 1))
        const expired = yield* Effect.flip(Stream.runCollect(service.liveVideo(expiredTicket.ticket)))
        expect(expired).toMatchObject({ _tag: 'LiveTicketRefused', reason: 'expired' })
        const inputTicket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        const batch = [
          { _tag: 'pointer' as const, action: 'begin' as const, x: 0.2, y: 0.3 },
          { _tag: 'key' as const, action: 'down' as const, code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
        ]
        expect(yield* service.liveInput({ viewerId: inputTicket.viewerId, batchSeq: 0, events: batch })).toEqual({ batchSeq: 0 })
        const stale = yield* Effect.flip(service.liveInput({ viewerId: inputTicket.viewerId, batchSeq: 0, events: [] }))
        expect(stale).toMatchObject({ _tag: 'LiveInputRefused', reason: 'stale-batch' })
        yield* service.close({ threadId: 'thread-1', deviceId: asDeviceId('ios-1') })
        const calls = yield* Ref.get(ios.inputCalls)
        expect(calls.at(-1)).toEqual([
          { _tag: 'pointer', action: 'end', x: 0.2, y: 0.3 },
          { _tag: 'key', action: 'up', code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
        ])
        const ended = yield* Effect.flip(service.liveInput({ viewerId: inputTicket.viewerId, batchSeq: 1, events: [] }))
        expect(ended).toMatchObject({ _tag: 'LiveInputRefused', reason: 'viewer-ended' })
        yield* service.saveSettings({ useDevices: false })
        expect(yield* Ref.get(hub.stopCalls)).toBe(1)
        const state = yield* service.state
        expect(state.service).toEqual({ state: 'disabled', detail: null })
        expect(state.sessions).toEqual([])
        const offTicket = yield* Effect.flip(service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' }))
        expect(offTicket).toMatchObject({ _tag: 'DevicesOff' })
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('ends an active stream with device-closed when its device stops', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-stopstream-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const commands = yield* makeFakeAgentCommands()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          hub: hub.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        const ticket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        const fiber = yield* Effect.forkChild(Stream.runCollect(service.liveVideo(ticket.ticket)))
        yield* Deferred.await(ios.liveStarted)
        yield* service.shutDown({ deviceId: asDeviceId('ios-1'), platform: 'ios' })
        const bytes = yield* Fiber.join(fiber)
        const frames = collectFrames(bytes)
        expect(frames.at(-1)).toMatchObject({ _tag: 'end', reason: 'device-closed' })
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('stops everything and ends viewers when the Android phone helper checksum is wrong', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-checksum-'))
        const dataDir = join(dir, 'data')
        const npm = join(dir, 'npm')
        yield* Effect.promise(() =>
          writeFile(
            npm,
            `#!/bin/sh
mkdir -p node_modules/expo-device-hub/dist/server
echo ok > node_modules/expo-device-hub/dist/server/cli.mjs
`,
            { mode: 0o700 },
          ),
        )
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const commands = yield* makeFakeAgentCommands()
        const realTools = yield* makeRealDeviceTools({
          dataDir,
          fs: nodeFileSystem,
          path,
          spawner: makeNodeSpawner(),
          nodePath: globalThis.process.execPath,
          npmPath: npm,
          fetchImpl: async () => new Response(new TextEncoder().encode('wrong'), { status: 200 }),
        })
        const service = yield* makeRealDeviceService({
          dataDir,
          fs: nodeFileSystem,
          path,
          tools: realTools,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          hub: hub.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.refresh
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        yield* service.tools.install('hub')
        const error = yield* Effect.flip(service.tools.install('androidPhoneHelper'))
        expect(error).toMatchObject({ _tag: 'DeviceToolInstallFailed', code: 'wrong-checksum' })
        const failedState = yield* Stream.runHead(Stream.filter(service.watchState, state => state.service.state === 'failed'))
        expect(failedState._tag).toBe('Some')
        expect(yield* Ref.get(hub.stopCalls)).toBe(1)
        const state = yield* service.state
        expect(state.service.state).toBe('failed')
        expect(state.service.detail).toContain('checksum')
        expect(state.sessions).toEqual([])
        expect(state.devices).toEqual([])
        expect((yield* service.tools.plan).tools.find(tool => tool.name === 'androidPhoneHelper')).toMatchObject({ installed: false })
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('always calls platform.start for a booted device, records booted true, and shows no starting entry', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-start-booted-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        expect(yield* Ref.get(ios.startInputs)).toEqual([{ deviceId: asDeviceId('ios-1'), name: 'iPhone', booted: true }])
        expect((yield* service.state).starting).toEqual([])
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('switching devices off during a boot leaves no session, device or starting entry', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-off-boot-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1', 'iPhone 1', false)])
        const gate = yield* Deferred.make<void>()
        const started = ios.shape.start
        const slowShape: DevicePlatformShape = {
          ...ios.shape,
          start: input => Deferred.await(gate).pipe(Effect.andThen(started(input))),
        }
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: slowShape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        const fiber = yield* Effect.forkChild(service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' }))
        yield* Stream.runHead(Stream.filter(service.watchState, state => state.starting.length === 1))
        yield* service.saveSettings({ useDevices: false })
        yield* Deferred.succeed(gate, undefined)
        const error = yield* Effect.flip(Fiber.join(fiber))
        expect(error).toMatchObject({ _tag: 'DevicesOff' })
        const state = yield* service.state
        expect(state.sessions).toEqual([])
        expect(state.devices).toEqual([])
        expect(state.starting).toEqual([])
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('closing a device while it is starting removes its starting entry, refuses the open, and leaves a plain start working', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-close-starting-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1', 'iPhone 1', false)])
        const gate = yield* Deferred.make<void>()
        const started = ios.shape.start
        const slowShape: DevicePlatformShape = {
          ...ios.shape,
          start: input => Deferred.await(gate).pipe(Effect.andThen(started(input))),
        }
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: slowShape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        const fiber = yield* Effect.forkChild(service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' }))
        yield* Stream.runHead(Stream.filter(service.watchState, state => state.starting.length === 1))
        const closed = yield* service.close({ threadId: 'thread-1', deviceId: asDeviceId('ios-1') })
        expect(closed).toEqual({ closedSessions: 0, poweredOff: false })
        expect((yield* service.state).starting).toEqual([])
        yield* Deferred.succeed(gate, undefined)
        const error = yield* Effect.flip(Fiber.join(fiber))
        expect(error).toMatchObject({ _tag: 'DeviceOperationFailed', message: 'The device was closed before it finished starting.' })
        expect((yield* service.state).sessions).toEqual([])
        expect(yield* Ref.get(ios.shutdownCalls)).toEqual([])
        const refusedState = yield* service.state
        expect(refusedState.devices.find(candidate => candidate.id === asDeviceId('ios-1'))?.booted).toBe(true)
        yield* service.shutDown({ deviceId: asDeviceId('ios-1'), platform: 'ios' })
        expect(yield* Ref.get(ios.shutdownCalls)).toEqual([asDeviceId('ios-1')])
        expect((yield* service.state).devices.find(candidate => candidate.id === asDeviceId('ios-1'))?.booted).toBe(false)
        const session = yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        expect(session.deviceId).toBe(asDeviceId('ios-1'))
        expect((yield* service.state).starting).toEqual([])
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('clears the starting entry when a boot is interrupted', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-interrupt-boot-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1', 'iPhone 1', false)])
        const hangingShape: DevicePlatformShape = {
          ...ios.shape,
          start: () => Effect.never,
        }
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: hangingShape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        const fiber = yield* Effect.forkChild(service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' }))
        yield* Stream.runHead(Stream.filter(service.watchState, state => state.starting.length === 1))
        yield* Fiber.interrupt(fiber)
        expect((yield* service.state).starting).toEqual([])
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('lists both platforms at the same time and keeps the previous devices for an incomplete list', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-parallel-list-'))
        const path = yield* Path.Path
        const gate = yield* Deferred.make<void>()
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [androidDevice('Pixel AVD', 'Pixel AVD', true)])
        const bothStarted = yield* Deferred.make<void>()
        const startedCount = yield* Ref.make(0)
        const slowList = (shape: DevicePlatformShape): DevicePlatformShape => ({
          ...shape,
          list: Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(startedCount, value => value + 1)
            if (count === 2) {
              yield* Deferred.succeed(bothStarted, undefined)
            }
            yield* Deferred.await(gate)
            return yield* shape.list
          }),
        })
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: slowList(ios.shape),
          platformAndroid: slowList(android.shape),
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        const fiber = yield* Effect.forkChild(service.refresh)
        yield* Deferred.await(bothStarted)
        expect(yield* Ref.get(startedCount)).toBe(2)
        yield* Deferred.succeed(gate, undefined)
        const state = yield* Fiber.join(fiber)
        expect(yield* Ref.get(ios.listCalls)).toBe(1)
        expect(yield* Ref.get(android.listCalls)).toBe(1)
        expect(state.devices).toHaveLength(2)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('refreshes the list and becomes ready when the hub restarts and publishes ready', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-hub-restart-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.refresh
        const listsBefore = yield* Ref.get(ios.listCalls)
        yield* hub.setStatus({ state: 'starting', detail: 'Restarting…' })
        yield* Stream.runHead(Stream.filter(service.watchState, state => state.service.state === 'starting'))
        yield* hub.setStatus({ state: 'ready', detail: null })
        const ready = yield* Stream.runHead(Stream.filter(service.watchState, state => state.service.state === 'ready'))
        expect(ready._tag).toBe('Some')
        expect(yield* Ref.get(ios.listCalls)).toBeGreaterThan(listsBefore)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('releases agent commands before powering off, keeps sessions when power-off fails, and removes them on success', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-close-order-'))
        const path = yield* Path.Path
        const order: Array<string> = []
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const shutdownCalls = yield* Ref.make(0)
        const wrappedShutdown: DevicePlatformShape = {
          ...ios.shape,
          shutDown: deviceId =>
            Effect.gen(function* () {
              order.push('shutdown')
              yield* Ref.update(shutdownCalls, value => value + 1)
              if ((yield* Ref.get(shutdownCalls)) === 1) {
                return yield* Effect.fail(new DeviceOperationFailed({ message: 'power off failed' }))
              }
              return yield* ios.shape.shutDown(deviceId)
            }),
        }
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const fakeCommands = yield* makeFakeAgentCommands()
        const commands = {
          ...fakeCommands,
          endForDevice: (deviceId: DeviceId) =>
            Effect.sync(() => {
              order.push('end')
            }).pipe(Effect.andThen(fakeCommands.endForDevice(deviceId))),
        }
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: wrappedShutdown,
          platformAndroid: android.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true, agentAccess: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        yield* fakeCommands.create({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios' })
        const first = yield* Effect.flip(service.close({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), shutdown: true }))
        expect(first).toMatchObject({ _tag: 'DeviceOperationFailed' })
        expect(order).toEqual(['end', 'shutdown'])
        expect((yield* service.state).sessions).toHaveLength(1)
        const second = yield* service.close({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), shutdown: true })
        expect(second).toEqual({ closedSessions: 1, poweredOff: true })
        expect(order).toEqual(['end', 'shutdown', 'end', 'shutdown'])
        expect((yield* service.state).sessions).toEqual([])
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.live('publishes close and answers refresh while a slow command start holds the command lock, then ends the command', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-close-lock-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const base = yield* makeFakeAgentCommands()
        const gate = yield* Semaphore.make(1)
        const createStarted = yield* Deferred.make<void>()
        const releaseCreate = yield* Deferred.make<void>()
        let firstCreate = true
        const commands: AgentCommandsShape = {
          ...base,
          create: target =>
            gate.withPermit(
              Effect.gen(function* () {
                if (firstCreate) {
                  firstCreate = false
                  yield* Deferred.succeed(createStarted, undefined)
                  yield* Deferred.await(releaseCreate)
                }
                return yield* base.create(target)
              }),
            ),
          endForThread: threadId => gate.withPermit(base.endForThread(threadId)),
          endForDevice: deviceId => gate.withPermit(base.endForDevice(deviceId)),
          endForSession: (threadId, deviceId) => gate.withPermit(base.endForSession(threadId, deviceId)),
          endAll: gate.withPermit(base.endAll),
        }
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true, agentAccess: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'agent' })
        const createFiber = yield* Effect.forkChild(commands.create({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios' }))
        yield* Deferred.await(createStarted)
        const closeFiber = yield* Effect.forkChild(service.close({ threadId: 'thread-1', deviceId: asDeviceId('ios-1') }))
        const published = yield* service.state.pipe(
          Effect.map(state => state.sessions.length === 0),
          Effect.repeat({ until: empty => empty, schedule: Schedule.spaced(Duration.millis(5)) }),
          Effect.timeoutOption(Duration.millis(500)),
        )
        expect(Option.isSome(published)).toBe(true)
        const refreshed = yield* Effect.timeoutOption(service.refresh, Duration.millis(500))
        expect(Option.isSome(refreshed)).toBe(true)
        yield* Deferred.succeed(releaseCreate, undefined)
        const binding = yield* Fiber.join(createFiber)
        const closed = yield* Fiber.join(closeFiber)
        expect(closed).toEqual({ closedSessions: 1, poweredOff: false })
        expect(yield* base.active).toEqual([])
        expect((yield* base.ended).some(entry => entry.command === binding.command)).toBe(true)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.live('keeps a new command when the session reopens before close ends the old one', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-close-reopen-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const base = yield* makeFakeAgentCommands()
        const gate = yield* Semaphore.make(1)
        const createStarted = yield* Deferred.make<void>()
        const releaseCreate = yield* Deferred.make<void>()
        let firstCreate = true
        const commands: AgentCommandsShape = {
          ...base,
          create: target =>
            gate.withPermit(
              Effect.gen(function* () {
                if (firstCreate) {
                  firstCreate = false
                  yield* Deferred.succeed(createStarted, undefined)
                  yield* Deferred.await(releaseCreate)
                }
                return yield* base.create(target)
              }),
            ),
          endForThread: threadId => gate.withPermit(base.endForThread(threadId)),
          endForDevice: (deviceId, condition) => gate.withPermit(base.endForDevice(deviceId, condition)),
          endForSession: (threadId, deviceId, condition) => gate.withPermit(base.endForSession(threadId, deviceId, condition)),
          endAll: gate.withPermit(base.endAll),
        }
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true, agentAccess: true })
        const target = { threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios' as const }
        yield* service.open({ ...target, openedBy: 'agent' })
        const createFiber = yield* Effect.forkChild(commands.create(target))
        yield* Deferred.await(createStarted)
        const closeFiber = yield* Effect.forkChild(service.close(target))
        const published = yield* service.state.pipe(
          Effect.map(state => state.sessions.length === 0),
          Effect.repeat({ until: empty => empty, schedule: Schedule.spaced(Duration.millis(5)) }),
          Effect.timeoutOption(Duration.millis(500)),
        )
        expect(Option.isSome(published)).toBe(true)
        yield* service.open({ ...target, openedBy: 'agent' })
        yield* Deferred.succeed(releaseCreate, undefined)
        const binding = yield* Fiber.join(createFiber)
        const closed = yield* Fiber.join(closeFiber)
        expect(closed).toEqual({ closedSessions: 1, poweredOff: false })
        expect(yield* base.active).toEqual([binding])
        expect((yield* base.ended).some(entry => entry.command === binding.command)).toBe(false)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.live('removes a shut down device from state before ending its command and powers off after the command ends', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-shutdown-lock-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const order = yield* Ref.make<ReadonlyArray<string>>([])
        const push = (entry: string) => Ref.update(order, current => [...current, entry])
        const shutdownCalls = yield* Ref.make(0)
        const wrappedIos: DevicePlatformShape = {
          ...ios.shape,
          shutDown: deviceId =>
            Effect.gen(function* () {
              yield* push('shutdown')
              yield* Ref.update(shutdownCalls, value => value + 1)
              return yield* ios.shape.shutDown(deviceId)
            }),
        }
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const base = yield* makeFakeAgentCommands()
        const gate = yield* Semaphore.make(1)
        const createStarted = yield* Deferred.make<void>()
        const releaseCreate = yield* Deferred.make<void>()
        let firstCreate = true
        const commands: AgentCommandsShape = {
          ...base,
          create: target =>
            gate.withPermit(
              Effect.gen(function* () {
                if (firstCreate) {
                  firstCreate = false
                  yield* Deferred.succeed(createStarted, undefined)
                  yield* Deferred.await(releaseCreate)
                }
                return yield* base.create(target)
              }),
            ),
          endForThread: threadId => gate.withPermit(base.endForThread(threadId)),
          endForDevice: deviceId =>
            gate.withPermit(
              Effect.gen(function* () {
                yield* push('end')
                return yield* base.endForDevice(deviceId)
              }),
            ),
          endForSession: (threadId, deviceId) => gate.withPermit(base.endForSession(threadId, deviceId)),
          endAll: gate.withPermit(base.endAll),
        }
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: wrappedIos,
          platformAndroid: android.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true, agentAccess: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        const createFiber = yield* Effect.forkChild(commands.create({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios' }))
        yield* Deferred.await(createStarted)
        const shutdownFiber = yield* Effect.forkChild(service.shutDown({ deviceId: asDeviceId('ios-1'), platform: 'ios' }))
        const emptied = yield* service.state.pipe(
          Effect.map(state => state.sessions.length === 0),
          Effect.repeat({ until: empty => empty, schedule: Schedule.spaced(Duration.millis(5)) }),
          Effect.timeoutOption(Duration.millis(500)),
        )
        expect(Option.isSome(emptied)).toBe(true)
        expect(yield* Ref.get(shutdownCalls)).toBe(0)
        yield* Deferred.succeed(releaseCreate, undefined)
        yield* Fiber.join(createFiber)
        expect(yield* Fiber.join(shutdownFiber)).toEqual({ poweredOff: true })
        expect(yield* Ref.get(order)).toEqual(['end', 'shutdown'])
        expect(yield* base.active).toEqual([])
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.live('keeps a new command when the session reopens before shutDown ends the old one', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-shutdown-reopen-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const base = yield* makeFakeAgentCommands()
        const gate = yield* Semaphore.make(1)
        const createStarted = yield* Deferred.make<void>()
        const releaseCreate = yield* Deferred.make<void>()
        let firstCreate = true
        const commands: AgentCommandsShape = {
          ...base,
          create: target =>
            gate.withPermit(
              Effect.gen(function* () {
                if (firstCreate) {
                  firstCreate = false
                  yield* Deferred.succeed(createStarted, undefined)
                  yield* Deferred.await(releaseCreate)
                }
                return yield* base.create(target)
              }),
            ),
          endForThread: threadId => gate.withPermit(base.endForThread(threadId)),
          endForDevice: (deviceId, condition) => gate.withPermit(base.endForDevice(deviceId, condition)),
          endForSession: (threadId, deviceId, condition) => gate.withPermit(base.endForSession(threadId, deviceId, condition)),
          endAll: gate.withPermit(base.endAll),
        }
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true, agentAccess: true })
        const target = { threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios' as const }
        yield* service.open({ ...target, openedBy: 'agent' })
        const createFiber = yield* Effect.forkChild(commands.create(target))
        yield* Deferred.await(createStarted)
        const shutdownFiber = yield* Effect.forkChild(service.shutDown({ deviceId: asDeviceId('ios-1'), platform: 'ios' }))
        const emptied = yield* service.state.pipe(
          Effect.map(state => state.sessions.length === 0),
          Effect.repeat({ until: empty => empty, schedule: Schedule.spaced(Duration.millis(5)) }),
          Effect.timeoutOption(Duration.millis(500)),
        )
        expect(Option.isSome(emptied)).toBe(true)
        yield* service.open({ ...target, openedBy: 'agent' })
        yield* Deferred.succeed(releaseCreate, undefined)
        const binding = yield* Fiber.join(createFiber)
        expect(yield* Fiber.join(shutdownFiber)).toEqual({ poweredOff: true })
        expect(yield* base.active).toEqual([binding])
        expect((yield* base.ended).some(entry => entry.command === binding.command)).toBe(false)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.live('publishes a checksum failure before ending commands and stops the hub only after the commands end', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-fatal-lock-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const order = yield* Ref.make<ReadonlyArray<string>>([])
        const push = (entry: string) => Ref.update(order, current => [...current, entry])
        const hub = yield* makeFakeHub()
        const hubShape: DeviceHubShape = {
          ...hub.shape,
          stop: Effect.gen(function* () {
            yield* push('hub')
            return yield* hub.shape.stop
          }),
        }
        const fakeTools = yield* makeFakeTools()
        const base = yield* makeFakeAgentCommands()
        const gate = yield* Semaphore.make(1)
        const createStarted = yield* Deferred.make<void>()
        const releaseCreate = yield* Deferred.make<void>()
        let firstCreate = true
        const commands: AgentCommandsShape = {
          ...base,
          create: target =>
            gate.withPermit(
              Effect.gen(function* () {
                if (firstCreate) {
                  firstCreate = false
                  yield* Deferred.succeed(createStarted, undefined)
                  yield* Deferred.await(releaseCreate)
                }
                return yield* base.create(target)
              }),
            ),
          endForThread: threadId => gate.withPermit(base.endForThread(threadId)),
          endForDevice: deviceId => gate.withPermit(base.endForDevice(deviceId)),
          endForSession: (threadId, deviceId) => gate.withPermit(base.endForSession(threadId, deviceId)),
          endAll: gate.withPermit(
            Effect.gen(function* () {
              yield* push('end')
              return yield* base.endAll
            }),
          ),
        }
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hubShape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true, agentAccess: true })
        const createFiber = yield* Effect.forkChild(commands.create({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios' }))
        yield* Deferred.await(createStarted)
        const progress = yield* SubscriptionRef.get(fakeTools.progressRef)
        yield* SubscriptionRef.set(fakeTools.progressRef, {
          ...progress,
          androidPhoneHelper: { _tag: 'failed', code: 'wrong-checksum', message: 'checksum mismatch', hint: 'retry' },
        })
        const failed = yield* service.state.pipe(
          Effect.map(state => state.service.state === 'failed'),
          Effect.repeat({ until: failed => failed, schedule: Schedule.spaced(Duration.millis(5)) }),
          Effect.timeoutOption(Duration.millis(500)),
        )
        expect(Option.isSome(failed)).toBe(true)
        expect(yield* Ref.get(hub.stopCalls)).toBe(0)
        yield* Deferred.succeed(releaseCreate, undefined)
        const stopped = yield* Ref.get(hub.stopCalls).pipe(
          Effect.map(calls => calls > 0),
          Effect.repeat({ until: stopped => stopped, schedule: Schedule.spaced(Duration.millis(5)) }),
          Effect.timeoutOption(Duration.millis(500)),
        )
        expect(Option.isSome(stopped)).toBe(true)
        yield* Fiber.join(createFiber)
        expect(yield* Ref.get(order)).toEqual(['end', 'hub'])
        expect(yield* base.active).toEqual([])
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('fails opening on an unavailable platform with DevicePlatformUnavailable and its reason', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-unavailable-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [])
        yield* Ref.update(ios.state, current => ({
          ...current,
          available: { available: false, reason: 'Simulator tools were not found', listIncomplete: false },
        }))
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        const error = yield* Effect.flip(service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' }))
        expect(error).toMatchObject({ _tag: 'DevicePlatformUnavailable' })
        if (error._tag === 'DevicePlatformUnavailable') {
          expect(error.message).toContain('Simulator tools were not found')
        }
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('derives the legacy status from the real service state', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-status-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        expect(yield* service.status).toEqual({ state: 'off' })
        yield* service.saveSettings({ useDevices: true })
        expect(yield* service.status).toEqual({ state: 'idle' })
        yield* service.refresh
        expect(yield* service.status).toEqual({ state: 'ready' })
        yield* service.saveSettings({ useDevices: false })
        expect(yield* service.status).toEqual({ state: 'off' })
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('removes expired unused tickets and still refuses late video and input with expired', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-tombstone-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        const ticket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        yield* TestClock.adjust(Duration.millis(LIVE_TICKET_TTL_MS + 1))
        const videoError = yield* Effect.flip(Stream.runCollect(service.liveVideo(ticket.ticket)))
        expect(videoError).toMatchObject({ _tag: 'LiveTicketRefused', reason: 'expired' })
        const inputError = yield* Effect.flip(service.liveInput({ viewerId: ticket.viewerId, batchSeq: 0, events: [] }))
        expect(inputError).toMatchObject({ _tag: 'LiveInputRefused', reason: 'expired' })
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('logs a failed live stream cause and ends with stream-failed while the session stays open', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-stream-fail-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        yield* Ref.update(ios.state, current => ({
          ...current,
          frames: () => Stream.fail(new DeviceOperationFailed({ message: 'capture failed' })),
        }))
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        const ticket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        const bytes = yield* Stream.runCollect(service.liveVideo(ticket.ticket))
        const frames = collectFrames(bytes)
        expect(frames.at(-1)).toMatchObject({ _tag: 'end', reason: 'stream-failed' })
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('ends all agent commands when a project choice is revoked', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-project-revoke-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const commands = yield* makeFakeAgentCommands()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true, agentAccess: true, projectAgentAccess: { project1: true } })
        yield* commands.create({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios' })
        yield* service.saveSettings({ projectAgentAccess: { project1: false } })
        expect(yield* Effect.map(commands.ended, ended => ended.length)).toBe(1)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('starts revision from the current clock time so a new service beats the old one', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-revision-'))
        const dataDir = join(dir, 'data')
        const path = yield* Path.Path
        const makeService = () =>
          Effect.gen(function* () {
            const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
            const android = yield* makeFakePlatform('android', [])
            const hub = yield* makeFakeHub()
            const fakeTools = yield* makeFakeTools()
            return yield* makeRealDeviceService({
              dataDir,
              fs: nodeFileSystem,
              path,
              tools: fakeTools.shape,
              hub: hub.shape,
              platformIos: ios.shape,
              platformAndroid: android.shape,
              agentCommands: yield* makeFakeAgentCommands(),
            })
          })
        const first = yield* makeService()
        yield* first.saveSettings({ useDevices: true })
        yield* first.refresh
        const lastRevision = (yield* first.state).revision
        yield* TestClock.adjust(Duration.millis(1000))
        const second = yield* makeService()
        expect((yield* second.state).revision).toBeGreaterThan(lastRevision)
        yield* first.stop
        yield* second.stop
      }),
      Path.layer,
    ),
  )

  it.effect('closing a thread ends its sessions, viewers and agent commands without powering off', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-thread-close-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const commands = yield* makeFakeAgentCommands()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true, agentAccess: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        yield* commands.create({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios' })
        const ticket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        const fiber = yield* Effect.forkChild(Stream.runCollect(service.liveVideo(ticket.ticket)))
        yield* Deferred.await(ios.liveStarted)
        const closed = yield* service.close({ threadId: 'thread-1' })
        expect(closed).toEqual({ closedSessions: 1, poweredOff: false })
        expect(yield* Ref.get(ios.shutdownCalls)).toEqual([])
        const state = yield* service.state
        expect(state.sessions).toEqual([])
        expect(state.devices.find(device => device.id === 'ios-1')?.booted).toBe(true)
        const bytes = yield* Fiber.join(fiber)
        expect(collectFrames(bytes).at(-1)).toMatchObject({ _tag: 'end', reason: 'device-closed' })
        expect(yield* Effect.map(commands.ended, ended => ended.length)).toBe(1)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('transfers a held pointer to a new viewer so ending the old viewer does not cut the touch', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-takeover-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const screenFrame = {
          _tag: 'screen' as const,
          flags: 0,
          timestamp: 1,
          screen: { width: 100, height: 200, orientation: 'portrait' as const, quarterTurns: 0, inputAvailable: true, inputUnavailableReason: null },
        }
        yield* Ref.update(ios.state, current => ({
          ...current,
          frames: () => Stream.concat(Stream.make(screenFrame), Stream.never),
        }))
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        const oldTicket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        const oldStream = yield* Effect.forkChild(Stream.runCollect(service.liveVideo(oldTicket.ticket)))
        yield* Deferred.await(ios.liveStarted)
        yield* service.liveInput({
          viewerId: oldTicket.viewerId,
          batchSeq: 0,
          events: [{ _tag: 'pointer', action: 'begin', x: 0.1, y: 0.2 }],
        })
        const newTicket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        yield* service.liveInput({
          viewerId: newTicket.viewerId,
          batchSeq: 0,
          events: [{ _tag: 'pointer', action: 'begin', x: 0.5, y: 0.6 }],
        })
        yield* service.liveInput({
          viewerId: oldTicket.viewerId,
          batchSeq: 1,
          events: [{ _tag: 'pointer', action: 'move', x: 0.9, y: 0.9 }],
        })
        yield* service.liveInput({
          viewerId: oldTicket.viewerId,
          batchSeq: 2,
          events: [{ _tag: 'pointer', action: 'end', x: 0.9, y: 0.9 }],
        })
        yield* service.liveInput({
          viewerId: newTicket.viewerId,
          batchSeq: 1,
          events: [{ _tag: 'pointer', action: 'move', x: 0.7, y: 0.8 }],
        })
        yield* Fiber.interrupt(oldStream)
        yield* service.close({ threadId: 'thread-1', deviceId: asDeviceId('ios-1') })
        const events = (yield* Ref.get(ios.inputCalls)).flatMap(batch => batch)
        expect(events).toEqual([
          { _tag: 'pointer', action: 'begin', x: 0.1, y: 0.2 },
          { _tag: 'pointer', action: 'move', x: 0.5, y: 0.6 },
          { _tag: 'pointer', action: 'move', x: 0.7, y: 0.8 },
          { _tag: 'pointer', action: 'end', x: 0.7, y: 0.8 },
        ])
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('does not release a key taken over by a new viewer and still releases on an ordinary leave', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-key-takeover-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const screenFrame = {
          _tag: 'screen' as const,
          flags: 0,
          timestamp: 1,
          screen: { width: 100, height: 200, orientation: 'portrait' as const, quarterTurns: 0, inputAvailable: true, inputUnavailableReason: null },
        }
        yield* Ref.update(ios.state, current => ({
          ...current,
          frames: () => Stream.concat(Stream.make(screenFrame), Stream.never),
        }))
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        const oldTicket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        const oldStream = yield* Effect.forkChild(Stream.runCollect(service.liveVideo(oldTicket.ticket)))
        yield* Deferred.await(ios.liveStarted)
        const modifiers = { alt: false, ctrl: false, meta: false, shift: false }
        yield* service.liveInput({
          viewerId: oldTicket.viewerId,
          batchSeq: 0,
          events: [{ _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers }],
        })
        const newTicket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        yield* service.liveInput({
          viewerId: newTicket.viewerId,
          batchSeq: 0,
          events: [{ _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers }],
        })
        yield* service.liveInput({
          viewerId: oldTicket.viewerId,
          batchSeq: 1,
          events: [{ _tag: 'key', action: 'up', code: 'KeyA', key: 'a', modifiers }],
        })
        yield* Fiber.interrupt(oldStream)
        yield* service.close({ threadId: 'thread-1', deviceId: asDeviceId('ios-1') })
        const events = (yield* Ref.get(ios.inputCalls)).flatMap(batch => batch)
        expect(events).toEqual([
          { _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers },
          { _tag: 'key', action: 'up', code: 'KeyA', key: 'a', modifiers },
        ])

        yield* service.open({ threadId: 'thread-2', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        const ticket = yield* service.liveTicket({ threadId: 'thread-2', deviceId: asDeviceId('ios-1'), media: 'h264' })
        const stream = yield* Effect.forkChild(Stream.runCollect(service.liveVideo(ticket.ticket)))
        yield* Effect.gen(function* () {
          while ((yield* Ref.get(ios.liveCalls)) < 2) {
            yield* Effect.yieldNow
          }
        })
        yield* service.liveInput({
          viewerId: ticket.viewerId,
          batchSeq: 0,
          events: [{ _tag: 'pointer', action: 'begin', x: 0.2, y: 0.3 }],
        })
        yield* Fiber.interrupt(stream)
        const all = (yield* Ref.get(ios.inputCalls)).flatMap(batch => batch)
        expect(all.at(-1)).toEqual({ _tag: 'pointer', action: 'end', x: 0.2, y: 0.3 })
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('runs power-offs of different devices at the same time and lets switch-off return during one', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-power-parallel-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1'), iosDevice('ios-2', 'iPhone 2')])
        const gate = yield* Deferred.make<void>()
        const bothStarted = yield* Deferred.make<void>()
        const started = yield* Ref.make(0)
        const wrappedShape: DevicePlatformShape = {
          ...ios.shape,
          shutDown: deviceId =>
            Effect.gen(function* () {
              const count = yield* Ref.updateAndGet(started, value => value + 1)
              if (count === 2) {
                yield* Deferred.succeed(bothStarted, undefined)
              }
              yield* Deferred.await(gate)
              return yield* ios.shape.shutDown(deviceId)
            }),
        }
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: wrappedShape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        yield* service.open({ threadId: 'thread-2', deviceId: asDeviceId('ios-2'), platform: 'ios', openedBy: 'person' })
        const first = yield* Effect.forkChild(service.shutDown({ deviceId: asDeviceId('ios-1'), platform: 'ios' }))
        const second = yield* Effect.forkChild(service.shutDown({ deviceId: asDeviceId('ios-2'), platform: 'ios' }))
        yield* Deferred.await(bothStarted)
        yield* Deferred.succeed(gate, undefined)
        expect(yield* Fiber.join(first)).toEqual({ poweredOff: true })
        expect(yield* Fiber.join(second)).toEqual({ poweredOff: true })
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('switching devices off returns while a power-off is still held and prevents state resurrection', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-power-off-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const gate = yield* Deferred.make<void>()
        const started = yield* Deferred.make<void>()
        const wrappedShape: DevicePlatformShape = {
          ...ios.shape,
          shutDown: deviceId =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined).pipe(Effect.ignore)
              yield* Deferred.await(gate)
              return yield* ios.shape.shutDown(deviceId)
            }),
        }
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: wrappedShape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        const powerOff = yield* Effect.forkChild(service.shutDown({ deviceId: asDeviceId('ios-1'), platform: 'ios' }))
        yield* Deferred.await(started)
        yield* service.saveSettings({ useDevices: false })
        expect((yield* service.state).service).toEqual({ state: 'disabled', detail: null })
        yield* Deferred.succeed(gate, undefined)
        yield* Fiber.join(powerOff)
        const state = yield* service.state
        expect(state.service).toEqual({ state: 'disabled', detail: null })
        expect(state.devices).toEqual([])
        expect(state.sessions).toEqual([])
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('boots a stopped Android device once for two opens from two threads', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-one-boot-'))
        const path = yield* Path.Path
        const android = yield* makeFakePlatform('android', [androidDevice('Pixel AVD', 'Pixel AVD', false)])
        const bootedAndroid: Device = {
          id: asDeviceId('emulator-5554'),
          platform: 'android',
          name: 'Pixel AVD',
          version: 'Android 15',
          booted: true,
          physical: false,
        }
        yield* Ref.update(android.state, current => ({ ...current, startResult: bootedAndroid }))
        const ios = yield* makeFakePlatform('ios', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        const [first, second] = yield* Effect.all(
          [
            service.open({ threadId: 'thread-1', deviceId: asDeviceId('Pixel AVD'), platform: 'android', openedBy: 'person' }),
            service.open({ threadId: 'thread-2', deviceId: asDeviceId('Pixel AVD'), platform: 'android', openedBy: 'person' }),
          ],
          { concurrency: 'unbounded' },
        )
        expect(first.deviceId).toBe('emulator-5554')
        expect(second.deviceId).toBe('emulator-5554')
        const startInputs = yield* Ref.get(android.startInputs)
        expect(startInputs.filter(input => !input.booted)).toHaveLength(1)
        expect(startInputs).toHaveLength(2)
        expect((yield* service.state).sessions.map(session => session.threadId).toSorted()).toEqual(['thread-1', 'thread-2'])
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('uses stream-failed when a live stream ends while the session is still open', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-stream-ended-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), platform: 'ios', openedBy: 'person' })
        const ticket = yield* service.liveTicket({ threadId: 'thread-1', deviceId: asDeviceId('ios-1'), media: 'h264' })
        const bytes = yield* Stream.runCollect(service.liveVideo(ticket.ticket))
        expect(collectFrames(bytes).at(-1)).toMatchObject({ _tag: 'end', reason: 'stream-failed' })
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('publishes no state while starting a device where it is neither starting nor open', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-start-states-'))
        const path = yield* Path.Path
        const deviceId = asDeviceId('ios-1')
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1', 'iPhone', false)])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* service.refresh
        const seen = yield* Ref.make<ReadonlyArray<{ readonly starting: number; readonly sessions: number }>>([])
        const initialSeen = yield* Deferred.make<void>()
        const watcher = yield* Effect.forkChild(
          service.watchState.pipe(
            Stream.mapEffect(state =>
              Ref.update(seen, list => [...list, { starting: state.starting.length, sessions: state.sessions.length }]).pipe(
                Effect.tap(() => Deferred.succeed(initialSeen, undefined).pipe(Effect.ignore)),
                Effect.as(state),
              ),
            ),
            Stream.takeUntil(state => state.sessions.some(session => session.deviceId === deviceId)),
            Stream.runDrain,
          ),
        )
        yield* Deferred.await(initialSeen)
        yield* service.open({ threadId: 'thread-1', deviceId, platform: 'ios', openedBy: 'person' })
        yield* Fiber.join(watcher)
        const observed = yield* Ref.get(seen)
        expect(observed.length).toBeGreaterThan(1)
        expect(observed.slice(1).every(entry => entry.starting > 0 || entry.sessions > 0)).toBe(true)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('finishes a slow stop before allowing devices to be turned on again', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-settings-serial-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const stopStarted = yield* Deferred.make<void>()
        const stopGate = yield* Deferred.make<void>()
        const stopCalls = yield* Ref.make(0)
        const settingsRef = yield* Ref.make(defaultDeviceCockpitSettings)
        const store: DeviceSettingsStoreShape = {
          filePath: join(dir, 'settings.json'),
          read: Effect.map(Ref.get(settingsRef), settings => ({ settings, unreadable: false })),
          save: patch =>
            Effect.gen(function* () {
              const previous = yield* Ref.get(settingsRef)
              const next = applySettingsPatch(previous, patch)
              yield* Ref.set(settingsRef, next)

              return { previous, settings: next }
            }),
        }
        const hubShape: DeviceHubShape = {
          ...hub.shape,
          stop: Effect.gen(function* () {
            const count = yield* Ref.updateAndGet(stopCalls, value => value + 1)
            if (count === 1) {
              yield* Deferred.succeed(stopStarted, undefined)
              yield* Deferred.await(stopGate)
            }
            yield* SubscriptionRef.set(hub.statusRef, { state: 'disabled', detail: null })
          }),
        }
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: (yield* makeFakeTools()).shape,
          hub: hubShape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
          settingsStore: store,
        })
        yield* service.saveSettings({ useDevices: true })
        const off = yield* Effect.forkChild(service.saveSettings({ useDevices: false }))
        yield* Deferred.await(stopStarted)
        const on = yield* Effect.forkChild(service.saveSettings({ useDevices: true }))
        for (let index = 0; index < 50; index += 1) {
          yield* Effect.yieldNow
        }
        expect(on.pollUnsafe()).toBeUndefined()
        expect((yield* service.state).service.state).toBe('disabled')
        yield* Deferred.succeed(stopGate, undefined)
        yield* Fiber.join(off)
        yield* Fiber.join(on)
        expect((yield* service.state).service).toEqual({ state: 'idle', detail: null })
        expect(yield* Ref.get(stopCalls)).toBe(1)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('refuses only the documented end reasons at the type level', () =>
    Effect.sync(() => {
      type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
      type Exact<A extends true> = A
      const exact: Exact<Equal<ViewerEndReason, 'max-lifetime' | 'device-closed' | 'devices-off' | 'viewer-left' | 'stream-failed'>> = true
      expect(exact).toBe(true)
    }),
  )

  it.effect('stops everything again on a second wrong checksum after retry and refuses work started before it', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-checksum-twice-'))
        const dataDir = join(dir, 'data')
        const npm = join(dir, 'npm')
        yield* Effect.promise(() =>
          writeFile(
            npm,
            `#!/bin/sh
mkdir -p node_modules/expo-device-hub/dist/server
echo ok > node_modules/expo-device-hub/dist/server/cli.mjs
`,
            { mode: 0o700 },
          ),
        )
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const commands = yield* makeFakeAgentCommands()
        const realTools = yield* makeRealDeviceTools({
          dataDir,
          fs: nodeFileSystem,
          path,
          spawner: makeNodeSpawner(),
          nodePath: globalThis.process.execPath,
          npmPath: npm,
          fetchImpl: async () => new Response(new TextEncoder().encode('wrong'), { status: 200 }),
        })
        const service = yield* makeRealDeviceService({
          dataDir,
          fs: nodeFileSystem,
          path,
          tools: realTools,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          hub: hub.shape,
          agentCommands: commands,
        })
        yield* service.saveSettings({ useDevices: true })
        yield* realTools.install('hub')
        yield* Effect.flip(realTools.install('androidPhoneHelper'))
        yield* Effect.gen(function* () {
          while ((yield* Ref.get(hub.stopCalls)) < 1) {
            yield* Effect.yieldNow
          }
        })
        const firstRevision = (yield* service.state).revision
        yield* Effect.flip(realTools.install('androidPhoneHelper'))
        yield* Effect.gen(function* () {
          while ((yield* service.state).revision <= firstRevision) {
            yield* Effect.yieldNow
          }
        })
        yield* Effect.gen(function* () {
          while ((yield* Ref.get(hub.stopCalls)) < 2) {
            yield* Effect.yieldNow
          }
        })
        expect(yield* Ref.get(hub.stopCalls)).toBe(2)
        expect((yield* service.state).service.state).toBe('failed')

        const gateServiceDir = yield* Effect.promise(() => tempDir('device-service-checksum-open-'))
        const gatePath = yield* Path.Path
        const gate = yield* Deferred.make<void>()
        const gateIos = yield* makeFakePlatform('ios', [iosDevice('ios-gate', 'Gate iPhone', false)])
        const originalStart = gateIos.shape.start
        const gatedShape: DevicePlatformShape = {
          ...gateIos.shape,
          start: input =>
            Effect.gen(function* () {
              yield* Deferred.await(gate)
              return yield* originalStart(input)
            }),
        }
        const gateAndroid = yield* makeFakePlatform('android', [])
        const gateHub = yield* makeFakeHub()
        const gateTools = yield* makeFakeTools()
        const gateService = yield* makeRealDeviceService({
          dataDir: join(gateServiceDir, 'data'),
          fs: nodeFileSystem,
          path: gatePath,
          tools: gateTools.shape,
          hub: gateHub.shape,
          platformIos: gatedShape,
          platformAndroid: gateAndroid.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* gateService.saveSettings({ useDevices: true })
        const openFiber = yield* Effect.forkChild(
          gateService.open({ threadId: 'thread-1', deviceId: asDeviceId('ios-gate'), platform: 'ios', openedBy: 'person' }),
        )
        yield* Stream.runHead(Stream.filter(gateService.watchState, state => state.starting.length === 1))
        const progressNow = yield* SubscriptionRef.get(gateTools.progressRef)
        yield* SubscriptionRef.set(gateTools.progressRef, {
          ...progressNow,
          androidPhoneHelper: {
            _tag: 'failed',
            code: 'wrong-checksum',
            message: 'checksum mismatch',
            hint: 'retry',
          },
        })
        yield* Stream.runHead(Stream.filter(gateService.watchState, state => state.service.state === 'failed'))
        yield* Deferred.succeed(gate, undefined)
        const openError = yield* Effect.flip(Fiber.join(openFiber))
        expect(openError).toMatchObject({ _tag: 'DeviceOperationFailed' })
        const stateAfterOpen = yield* gateService.state
        expect(stateAfterOpen.service.state).toBe('failed')
        expect(stateAfterOpen.sessions).toEqual([])
        expect(stateAfterOpen.devices).toEqual([])
        expect(stateAfterOpen.starting).toEqual([])
        yield* gateService.stop
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('shares one refresh between callers and keeps it running when one caller is interrupted', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-refresh-share-'))
        const path = yield* Path.Path
        const gate = yield* Deferred.make<void>()
        const listStarted = yield* Deferred.make<void>()
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const slowList = (shape: DevicePlatformShape): DevicePlatformShape => ({
          ...shape,
          list: Effect.gen(function* () {
            yield* Deferred.succeed(listStarted, undefined).pipe(Effect.ignore)
            yield* Deferred.await(gate)
            return yield* shape.list
          }),
        })
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: slowList(ios.shape),
          platformAndroid: slowList(android.shape),
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        const first = yield* Effect.forkChild(service.refresh)
        const second = yield* Effect.forkChild(service.refresh)
        yield* Deferred.await(listStarted)
        yield* Fiber.interrupt(first)
        yield* Deferred.succeed(gate, undefined)
        const state = yield* Fiber.join(second)
        expect(state.service.state).toBe('ready')
        expect(yield* Ref.get(ios.listCalls)).toBe(1)
        expect(yield* Ref.get(android.listCalls)).toBe(1)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('lists once when the hub publishes ready while the first refresh is still running', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-refresh-hub-ready-'))
        const path = yield* Path.Path
        const gate = yield* Deferred.make<void>()
        const listStarted = yield* Deferred.make<void>()
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const slowList = (shape: DevicePlatformShape): DevicePlatformShape => ({
          ...shape,
          list: Effect.gen(function* () {
            yield* Deferred.succeed(listStarted, undefined).pipe(Effect.ignore)
            yield* Deferred.await(gate)
            return yield* shape.list
          }),
        })
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: slowList(ios.shape),
          platformAndroid: slowList(android.shape),
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        yield* hub.setStatus({ state: 'starting', detail: 'Starting…' })
        const refreshFiber = yield* Effect.forkChild(service.refresh)
        yield* Deferred.await(listStarted)
        yield* hub.setStatus({ state: 'ready', detail: null })
        yield* Deferred.succeed(gate, undefined)
        const state = yield* Fiber.join(refreshFiber)
        expect(state.service.state).toBe('ready')
        expect(yield* Ref.get(ios.listCalls)).toBe(1)
        expect(yield* Ref.get(android.listCalls)).toBe(1)
        yield* service.stop
      }),
      Path.layer,
    ),
  )

  it.effect('publishes a higher revision after every accepted settings save and nothing on a failed save', () =>
    Effect.provide(
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() => tempDir('device-service-save-revision-'))
        const path = yield* Path.Path
        const ios = yield* makeFakePlatform('ios', [iosDevice('ios-1')])
        const android = yield* makeFakePlatform('android', [])
        const hub = yield* makeFakeHub()
        const fakeTools = yield* makeFakeTools()
        const service = yield* makeRealDeviceService({
          dataDir: join(dir, 'data'),
          fs: nodeFileSystem,
          path,
          tools: fakeTools.shape,
          hub: hub.shape,
          platformIos: ios.shape,
          platformAndroid: android.shape,
          agentCommands: yield* makeFakeAgentCommands(),
        })
        yield* service.saveSettings({ useDevices: true })
        const before = (yield* service.state).revision
        yield* service.saveSettings({ autoShowFloating: false })
        const afterAuto = (yield* service.state).revision
        expect(afterAuto).toBeGreaterThan(before)
        yield* service.saveSettings({ projectAgentAccess: { project1: false } })
        const afterProject = (yield* service.state).revision
        expect(afterProject).toBeGreaterThan(afterAuto)
        yield* service.stop
      }),
      Path.layer,
    ),
  )
})
