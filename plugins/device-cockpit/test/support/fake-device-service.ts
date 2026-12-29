import { Clock, Duration, Effect, Fiber, Queue, Random, Ref, Stream, SubscriptionRef } from 'effect'
import type { DeviceAction } from '../../src/domain/device-actions.ts'
import { actionSupportedOn } from '../../src/domain/device-actions.ts'
import type { DeviceTargetRequest } from '../../src/domain/device-agent.ts'
import type { DeviceDetail } from '../../src/domain/device-detail.ts'
import {
  DeviceBootFailed,
  DeviceActionUnavailable,
  DeviceNotFound,
  DeviceNotOpen,
  DeviceOperationFailed,
  LiveInputRefused,
  LiveTicketRefused,
  devicesOffError,
} from '../../src/domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../../src/domain/device-errors.ts'
import type { DeviceEventLog, DeviceForegroundApp } from '../../src/domain/device-info.ts'
import { newestDeviceEventLog } from '../../src/domain/device-info.ts'
import type { LiveInputAck, LiveInputBatch, LiveInputEvent, LiveViewerInputState } from '../../src/domain/device-input.ts'
import { applyLiveInputEvents, emptyLiveViewerInputState, releaseLiveViewerInput, viewerBatchIsStale } from '../../src/domain/device-input.ts'
import type { LiveFrame, LiveMedia, LiveTicket } from '../../src/domain/device-live.ts'
import { LIVE_STREAM_MAX_MS, LIVE_TICKET_TTL_MS, encodeLiveFrame, quarterTurnsForOrientation } from '../../src/domain/device-live.ts'
import type { DeviceCockpitSettings, DeviceCockpitSettingsPatch } from '../../src/domain/device-settings.ts'
import { applySettingsPatch, defaultDeviceCockpitSettings } from '../../src/domain/device-settings.ts'
import { offDeviceServiceStatus } from '../../src/domain/device-service.ts'
import type { DeviceCockpitState, DevicePlatforms, DeviceSession } from '../../src/domain/device-state.ts'
import { initialDeviceCockpitState, offPlatforms } from '../../src/domain/device-state.ts'
import { missingDeviceToolProgresses } from '../../src/domain/device-tools.ts'
import type { Device, DeviceId, DeviceOrientation, DevicePlatform } from '../../src/domain/device-values.ts'
import { asDeviceId, platformLabel } from '../../src/domain/device-values.ts'
import type { DeviceServiceShape, OpenServiceRequest } from '../../src/server/device-service.ts'
import type { FakeAgentCommandsShape } from './fake-agent-commands.ts'
import { makeFakeAgentCommands } from './fake-agent-commands.ts'
import type { FakeDeviceToolsShape } from './fake-device-tools.ts'
import { makeFakeDeviceTools } from './fake-device-tools.ts'
import {
  FAKE_LIVE_CODEC,
  FAKE_LIVE_FRAME_INTERVAL_MS,
  FAKE_LIVE_HEIGHT,
  FAKE_LIVE_WIDTH,
  fakeH264Frames,
  fakeLiveJpegFixture,
  fakeScreenshotPngFixture,
} from './fake-live-fixture.ts'

const randomToken = (prefix: string): Effect.Effect<string> =>
  Effect.gen(function* () {
    const first = yield* Random.nextIntBetween(0, 0x7f_ff_ff_ff)
    const second = yield* Random.nextIntBetween(0, 0x7f_ff_ff_ff)

    return `${prefix}_${first.toString(36)}${second.toString(36)}`
  })

interface FakeOperationBehavior {
  readonly delayMs: number
  readonly failure: string | null
}

interface RecordedInputBatch {
  readonly viewerId: string
  readonly batchSeq: number
  readonly events: ReadonlyArray<LiveInputEvent>
}

interface RecordedInputRelease {
  readonly viewerId: string
  readonly events: ReadonlyArray<LiveInputEvent>
}

interface RecordedAction {
  readonly deviceId: DeviceId
  readonly platform: DevicePlatform
  readonly action: DeviceAction
}

export interface FakeDeviceServiceShape extends DeviceServiceShape {
  readonly tools: FakeDeviceToolsShape
  readonly agentCommands: FakeAgentCommandsShape
  readonly setStartBehavior: (behavior: Partial<FakeOperationBehavior>) => Effect.Effect<void>
  readonly setStopBehavior: (behavior: Partial<FakeOperationBehavior>) => Effect.Effect<void>
  readonly setDeviceBooted: (deviceId: DeviceId, booted: boolean) => Effect.Effect<void>
  readonly recordedInputBatches: Effect.Effect<ReadonlyArray<RecordedInputBatch>>
  readonly recordedInputReleases: Effect.Effect<ReadonlyArray<RecordedInputRelease>>
  readonly recordedActions: Effect.Effect<ReadonlyArray<RecordedAction>>
  readonly endViewer: (viewerId: string) => Effect.Effect<void>
}

const fakeIosInventory = [
  { id: 'fake-ios-phone', name: 'Demo iPhone 1', version: 'Fake iOS 1.0', booted: true },
  { id: 'fake-ios-tablet', name: 'Demo iPad 1', version: 'Fake iOS 1.0', booted: false },
  { id: 'fake-ios-duo', name: 'Demo iPhone Duo', version: 'Fake iOS 1.0', booted: false },
] as const

const fakeAndroidAvdName = 'Demo Pixel AVD'
const fakeAndroidSerial = 'emulator-5554'
const fakeAndroidDeviceId = 'FAKE-ANDROID-PHONE-01'
const fakeAndroidVersion = 'Fake Android 1.0'

interface FakeInventory {
  readonly iosBooted: Readonly<Record<string, boolean>>
  readonly androidEmulatorBooted: boolean
}

const initialInventory = (): FakeInventory => ({
  iosBooted: Object.fromEntries(fakeIosInventory.map(entry => [entry.id, entry.booted])),
  androidEmulatorBooted: false,
})

const androidEmulatorDevice = (booted: boolean): Device => ({
  id: asDeviceId(booted ? fakeAndroidSerial : fakeAndroidAvdName),
  platform: 'android',
  name: fakeAndroidAvdName,
  version: fakeAndroidVersion,
  booted,
  physical: false,
})

const androidPhysicalDevice: Device = {
  id: asDeviceId(fakeAndroidDeviceId),
  platform: 'android',
  name: 'Demo Android Phone',
  version: fakeAndroidVersion,
  booted: true,
  physical: true,
}

const listDevices = (inventory: FakeInventory): ReadonlyArray<Device> => [
  ...fakeIosInventory.map(entry => ({
    id: asDeviceId(entry.id),
    platform: 'ios' as const,
    name: entry.name,
    version: entry.version,
    booted: inventory.iosBooted[entry.id] === true,
    physical: false,
  })),
  androidEmulatorDevice(inventory.androidEmulatorBooted),
  androidPhysicalDevice,
]

const availablePlatforms: DevicePlatforms = {
  ios: { available: true, reason: null, listIncomplete: false },
  android: { available: true, reason: null, listIncomplete: false },
}

const deviceKey = (device: Pick<Device, 'platform' | 'name'>): string => `${device.platform}:${device.name}`

const initialDetail = (device: Device): DeviceDetail => ({
  deviceId: device.id,
  platform: device.platform,
  foregroundApp: device.platform === 'android' && device.physical ? 'com.fake.android.phone' : null,
  appearance: device.platform === 'ios' ? 'light' : 'dark',
  textSize: 'default',
  reduceMotion: false,
  increaseContrast: device.platform === 'ios' ? false : null,
  reduceTransparency: device.platform === 'ios' ? false : null,
  showBorders: device.platform === 'ios' ? false : null,
  voiceOver: device.platform === 'ios' ? false : null,
  networkEnabled: device.platform === 'android' ? true : null,
  liquidGlass: device.platform === 'ios' ? 'clear' : null,
  colorFilter: device.platform === 'ios' ? 'none' : null,
  orientation: 'portrait',
  location: null,
  fold: {
    shape: device.name === 'Demo iPhone Duo' ? 'open' : null,
    stance: device.name === 'Demo iPhone Duo' ? 'laptop' : null,
    posture: device.name === fakeAndroidAvdName ? 'open' : null,
  },
})

const findDevice = (devices: ReadonlyArray<Device>, platform: DevicePlatform, requestedId: DeviceId): Device | undefined =>
  devices.find(
    device =>
      device.platform === platform &&
      (device.id === requestedId || (device.platform === 'android' && !device.physical && device.booted && device.name === requestedId)),
  )

const fakeAccessibility = (device: Device) => ({
  screen: { width: FAKE_LIVE_WIDTH, height: FAKE_LIVE_HEIGHT },
  elements: [
    {
      id: 'fake-title',
      label: device.platform === 'ios' ? 'Fake iOS title' : 'Fake Android title',
      role: 'text',
      value: device.name,
      enabled: true,
      frame: { x: 0.08, y: 0.12, width: 0.84, height: 0.08 },
    },
    {
      id: 'fake-button',
      label: 'Fake button',
      role: 'button',
      value: null,
      enabled: true,
      frame: { x: 0.25, y: 0.5, width: 0.5, height: 0.1 },
    },
  ],
})

type FakeViewerEndReason = 'max-lifetime' | 'device-closed' | 'devices-off' | 'viewer-left' | 'stream-failed'

interface FakeViewerRecord {
  readonly ticket: string
  readonly viewerId: string
  readonly threadId: string
  readonly deviceId: DeviceId
  readonly platform: DevicePlatform
  readonly detailKey: string
  readonly media: LiveMedia
  readonly expiresAt: number
  readonly state: LiveViewerInputState
  readonly connected: boolean
  readonly endReason: FakeViewerEndReason | null
}

const nextFakeOrientation = (orientation: DeviceOrientation): DeviceOrientation =>
  orientation === 'portrait'
    ? 'landscape_left'
    : orientation === 'landscape_left'
      ? 'portrait_upside_down'
      : orientation === 'portrait_upside_down'
        ? 'landscape_right'
        : 'portrait'

const setToggleValue = (
  detail: DeviceDetail,
  setting: 'reduceMotion' | 'increaseContrast' | 'reduceTransparency' | 'showBorders' | 'voiceOver' | 'networkEnabled',
  value: boolean,
): DeviceDetail => {
  switch (setting) {
    case 'reduceMotion':
      return { ...detail, reduceMotion: value }
    case 'increaseContrast':
      return { ...detail, increaseContrast: value }
    case 'reduceTransparency':
      return { ...detail, reduceTransparency: value }
    case 'showBorders':
      return { ...detail, showBorders: value }
    case 'voiceOver':
      return { ...detail, voiceOver: value }
    case 'networkEnabled':
      return { ...detail, networkEnabled: value }
  }
}

export interface FakeDeviceServiceOptions {
  readonly maxStreamMs?: number
}

export const makeFakeDeviceService = (options: FakeDeviceServiceOptions = {}): Effect.Effect<FakeDeviceServiceShape> =>
  Effect.gen(function* () {
    const maxStreamMs = options.maxStreamMs ?? LIVE_STREAM_MAX_MS
    const settingsRef = yield* Ref.make<DeviceCockpitSettings>(defaultDeviceCockpitSettings)
    const stateRef = yield* SubscriptionRef.make<DeviceCockpitState>(initialDeviceCockpitState())
    const publish = (change: (state: DeviceCockpitState) => DeviceCockpitState): Effect.Effect<DeviceCockpitState> =>
      SubscriptionRef.updateAndGet(stateRef, state => ({ ...change(state), revision: state.revision + 1 }))
    const tools = yield* makeFakeDeviceTools({
      progress: missingDeviceToolProgresses,
      onChange: progress => publish(state => ({ ...state, tools: progress })).pipe(Effect.asVoid),
    })
    const agentCommands = yield* makeFakeAgentCommands()
    const inventoryRef = yield* Ref.make<FakeInventory>(initialInventory())
    const startBehaviorRef = yield* Ref.make<FakeOperationBehavior>({ delayMs: 0, failure: null })
    const stopBehaviorRef = yield* Ref.make<FakeOperationBehavior>({ delayMs: 0, failure: null })
    const recordedInputBatchesRef = yield* Ref.make<ReadonlyArray<RecordedInputBatch>>([])
    const recordedInputReleasesRef = yield* Ref.make<ReadonlyArray<RecordedInputRelease>>([])
    const recordedActionsRef = yield* Ref.make<ReadonlyArray<RecordedAction>>([])
    const viewersRef = yield* Ref.make<ReadonlyMap<string, FakeViewerRecord>>(new Map())

    const knownDevices = [...listDevices(initialInventory()), androidEmulatorDevice(false)]
    const detailMap = new Map<string, DeviceDetail>()
    const foregroundRefs = new Map<string, SubscriptionRef.SubscriptionRef<DeviceForegroundApp>>()
    const eventLogRefs = new Map<string, SubscriptionRef.SubscriptionRef<DeviceEventLog>>()
    for (const device of knownDevices) {
      const key = deviceKey(device)
      if (detailMap.has(key)) {
        continue
      }
      const detail = initialDetail(device)
      detailMap.set(key, detail)
      foregroundRefs.set(key, yield* SubscriptionRef.make<DeviceForegroundApp>({ appId: detail.foregroundApp }))
      eventLogRefs.set(
        key,
        yield* SubscriptionRef.make<DeviceEventLog>({
          entries:
            device.platform === 'ios'
              ? [
                  { at: 1000, summary: 'Fake iOS event: app launched' },
                  { at: 2000, summary: 'Fake iOS event: screen ready' },
                ]
              : [{ at: 1500, summary: 'Fake Android event: screen ready' }],
        }),
      )
    }
    const detailRef = yield* Ref.make<ReadonlyMap<string, DeviceDetail>>(detailMap)

    const currentDetail = (device: Device): Effect.Effect<DeviceDetail> =>
      Effect.map(Ref.get(detailRef), map => {
        const stored = map.get(deviceKey(device)) ?? initialDetail(device)
        return { ...stored, deviceId: device.id, platform: device.platform }
      })

    const appendEvent = (key: string, summary: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const logRef = eventLogRefs.get(key)
        if (logRef === undefined) {
          return
        }
        const now = yield* Clock.currentTimeMillis
        const current = yield* SubscriptionRef.get(logRef)
        const next = newestDeviceEventLog([...current.entries, { at: now, summary }])
        yield* SubscriptionRef.set(logRef, next)
      })

    const setForeground = (key: string, appId: string | null): Effect.Effect<void> =>
      Effect.gen(function* () {
        const appRef = foregroundRefs.get(key)
        if (appRef !== undefined) {
          yield* SubscriptionRef.set(appRef, { appId })
        }
      })

    const endViewer = (viewerId: string, reason: FakeViewerEndReason = 'viewer-left'): Effect.Effect<void> =>
      Effect.gen(function* () {
        const viewers = yield* Ref.get(viewersRef)
        const record = viewers.get(viewerId)
        if (record === undefined || record.endReason !== null) {
          return
        }
        const released = releaseLiveViewerInput(record.state)
        const nextViewers = new Map(viewers)
        nextViewers.set(viewerId, { ...record, state: released.state, endReason: reason })
        yield* Ref.set(viewersRef, nextViewers)
        if (released.events.length > 0) {
          yield* Ref.update(recordedInputReleasesRef, releases => [...releases, { viewerId, events: released.events }])
        }
      })

    const endViewersForDevice = (deviceId: DeviceId, reason: FakeViewerEndReason): Effect.Effect<void> =>
      Effect.gen(function* () {
        const viewers = yield* Ref.get(viewersRef)
        for (const record of viewers.values()) {
          if (record.deviceId === deviceId && record.endReason === null) {
            yield* endViewer(record.viewerId, reason)
          }
        }
      })

    const endViewersForSession = (threadId: string, deviceId: DeviceId, reason: FakeViewerEndReason): Effect.Effect<void> =>
      Effect.gen(function* () {
        const viewers = yield* Ref.get(viewersRef)
        for (const record of viewers.values()) {
          if (record.threadId === threadId && record.deviceId === deviceId && record.endReason === null) {
            yield* endViewer(record.viewerId, reason)
          }
        }
      })

    const endAllViewers = (reason: FakeViewerEndReason): Effect.Effect<void> =>
      Effect.gen(function* () {
        const viewers = yield* Ref.get(viewersRef)
        for (const record of viewers.values()) {
          if (record.endReason === null) {
            yield* endViewer(record.viewerId, reason)
          }
        }
      })

    const ensureListed: Effect.Effect<DeviceCockpitState, DeviceCockpitOperationError> = Effect.gen(function* () {
      const settings = yield* Ref.get(settingsRef)
      if (!settings.useDevices) {
        return yield* Effect.fail(devicesOffError())
      }
      const state = yield* SubscriptionRef.get(stateRef)
      if (state.service.state === 'ready') {
        return state
      }
      const inventory = yield* Ref.get(inventoryRef)
      return yield* publish(previous => ({
        ...previous,
        service: { state: 'ready', detail: null },
        platforms: availablePlatforms,
        devices: listDevices(inventory),
      }))
    })

    const refresh: Effect.Effect<DeviceCockpitState, DeviceCockpitOperationError> = Effect.gen(function* () {
      const settings = yield* Ref.get(settingsRef)
      if (!settings.useDevices) {
        return yield* Effect.fail(devicesOffError())
      }
      const inventory = yield* Ref.get(inventoryRef)
      return yield* publish(previous => ({
        ...previous,
        service: { state: 'ready', detail: null },
        platforms: availablePlatforms,
        devices: listDevices(inventory),
      }))
    })

    const requireOpenDevice = (input: DeviceTargetRequest): Effect.Effect<Device, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        const state = yield* SubscriptionRef.get(stateRef)
        const session = state.sessions.find(
          candidate => candidate.threadId === input.threadId && (candidate.deviceId === input.deviceId || candidate.openedAs === input.deviceId),
        )
        if (session === undefined) {
          return yield* Effect.fail(new DeviceNotOpen({ message: `Device ${input.deviceId} is not open in this thread. Open it first.` }))
        }
        const device = state.devices.find(candidate => candidate.platform === session.platform && candidate.id === session.deviceId)
        if (device === undefined) {
          return yield* Effect.fail(new DeviceNotFound({ message: `Device ${session.deviceId} was not found.` }))
        }

        return device
      })

    const stopInventoryDevice = (device: Device): Effect.Effect<void, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        if (device.physical) {
          return yield* Effect.fail(new DeviceOperationFailed({ message: 'Device shutdown failed: physical devices cannot be shut down.' }))
        }
        const behavior = yield* Ref.get(stopBehaviorRef)
        if (behavior.delayMs > 0) {
          // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- virtual fake shutdown delay, advanced by TestClock in tests
          yield* Effect.sleep(Duration.millis(behavior.delayMs))
        }
        if (behavior.failure !== null) {
          return yield* Effect.fail(new DeviceOperationFailed({ message: `Device shutdown failed: ${behavior.failure}.` }))
        }
        const inventory = yield* Ref.get(inventoryRef)
        if (device.platform === 'ios') {
          yield* Ref.set(inventoryRef, { ...inventory, iosBooted: { ...inventory.iosBooted, [device.id]: false } })
        } else {
          yield* Ref.set(inventoryRef, { ...inventory, androidEmulatorBooted: false })
        }
      })

    const setDeviceBooted = (deviceId: DeviceId, booted: boolean): Effect.Effect<void> =>
      Effect.gen(function* () {
        const state = yield* SubscriptionRef.get(stateRef)
        const device = state.devices.find(candidate => candidate.id === deviceId)
        if (device === undefined || device.physical) {
          return
        }
        const inventory = yield* Ref.get(inventoryRef)
        if (device.platform === 'ios') {
          yield* Ref.set(inventoryRef, { ...inventory, iosBooted: { ...inventory.iosBooted, [deviceId]: booted } })
        } else {
          yield* Ref.set(inventoryRef, { ...inventory, androidEmulatorBooted: booted })
        }
        const nextInventory = yield* Ref.get(inventoryRef)
        yield* publish(previous => ({ ...previous, devices: listDevices(nextInventory) }))
      })

    const startInventoryDevice = (device: Device): Effect.Effect<Device> =>
      Effect.gen(function* () {
        const inventory = yield* Ref.get(inventoryRef)
        if (device.platform === 'ios') {
          yield* Ref.set(inventoryRef, { ...inventory, iosBooted: { ...inventory.iosBooted, [device.id]: true } })
          return { ...device, booted: true }
        }
        yield* Ref.set(inventoryRef, { ...inventory, androidEmulatorBooted: true })

        return { ...device, id: asDeviceId(fakeAndroidSerial), booted: true }
      })

    const open = (input: OpenServiceRequest): Effect.Effect<DeviceSession, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        yield* ensureListed
        const listed = yield* SubscriptionRef.get(stateRef)
        const device = findDevice(listed.devices, input.platform, input.deviceId)
        if (device === undefined) {
          return yield* Effect.fail(new DeviceNotFound({ message: `Device ${input.deviceId} was not found.` }))
        }
        let current = device
        let openedAs: DeviceId | undefined = input.deviceId !== device.id ? input.deviceId : undefined
        const clearStarting = () =>
          publish(previous => ({
            ...previous,
            starting: previous.starting.filter(
              entry => !(entry.threadId === input.threadId && entry.deviceId === device.id && entry.platform === device.platform),
            ),
          }))
        const finishOpen = Effect.gen(function* () {
          if (!device.booted) {
            const behavior = yield* Ref.get(startBehaviorRef)
            if (behavior.delayMs > 0) {
              // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- virtual fake start delay, advanced by TestClock in tests
              yield* Effect.sleep(Duration.millis(behavior.delayMs))
            }
            if (behavior.failure !== null) {
              return yield* Effect.fail(new DeviceBootFailed({ message: `Device ${device.id} failed to boot: ${behavior.failure}.` }))
            }
            const settingsNow = yield* Ref.get(settingsRef)
            if (!settingsNow.useDevices) {
              return yield* Effect.fail(devicesOffError())
            }
            const startedDevice = yield* startInventoryDevice(device)
            yield* appendEvent(deviceKey(startedDevice), `Started ${startedDevice.name}`)
            current = startedDevice
            if (startedDevice.id !== device.id) {
              openedAs ??= device.id
            }
          }
          const now = yield* Clock.currentTimeMillis
          const latest = yield* SubscriptionRef.get(stateRef)
          const existing = latest.sessions.find(
            session =>
              session.threadId === input.threadId &&
              session.platform === input.platform &&
              (session.deviceId === current.id || (openedAs !== undefined && (session.openedAs === openedAs || session.deviceId === openedAs))),
          )
          const openedAsFinal = openedAs ?? existing?.openedAs
          const keepOpenedAt = existing !== undefined && existing.openedBy === input.openedBy && device.booted
          const session: DeviceSession = {
            threadId: input.threadId,
            deviceId: current.id,
            platform: input.platform,
            openedAt: keepOpenedAt ? existing.openedAt : now,
            openedBy: input.openedBy,
            ...(openedAsFinal === undefined ? null : { openedAs: openedAsFinal }),
          }
          const inventory = yield* Ref.get(inventoryRef)
          yield* publish(previous => ({
            ...previous,
            devices: listDevices(inventory),
            starting: previous.starting.filter(
              entry => !(entry.threadId === input.threadId && entry.deviceId === device.id && entry.platform === input.platform),
            ),
            sessions: [
              ...previous.sessions.filter(
                candidate =>
                  !(
                    candidate.threadId === input.threadId &&
                    candidate.platform === input.platform &&
                    (candidate.deviceId === current.id ||
                      (openedAsFinal !== undefined && candidate.openedAs === openedAsFinal) ||
                      (openedAs !== undefined && candidate.deviceId === openedAs))
                  ),
              ),
              session,
            ],
          }))

          return session
        })
        if (device.booted) {
          return yield* finishOpen
        }
        yield* publish(previous => ({
          ...previous,
          starting: [...previous.starting, { threadId: input.threadId, deviceId: device.id, platform: device.platform, name: device.name }],
        }))
        return yield* finishOpen.pipe(Effect.onError(() => clearStarting().pipe(Effect.ignore)))
      })

    const close = (input: {
      readonly threadId: string
      readonly deviceId?: DeviceId
      readonly shutdown?: boolean
    }): Effect.Effect<{ readonly closedSessions: number; readonly poweredOff: boolean }, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        const state = yield* SubscriptionRef.get(stateRef)
        const matches = state.sessions.filter(
          session =>
            session.threadId === input.threadId && (input.deviceId === undefined || session.deviceId === input.deviceId || session.openedAs === input.deviceId),
        )
        if (matches.length === 0) {
          if (input.shutdown === true) {
            return yield* Effect.fail(
              new DeviceOperationFailed({
                message: 'Device session lookup failed: no matching session in this thread, so no shutdown was attempted.',
              }),
            )
          }
          return { closedSessions: 0, poweredOff: false }
        }
        if (input.shutdown !== true) {
          for (const session of matches) {
            yield* agentCommands.endForSession(session.threadId, session.deviceId)
            yield* endViewersForSession(session.threadId, session.deviceId, 'device-closed')
          }
          const matchedKeys = new Set(matches.map(session => `${session.threadId}|${session.platform}|${session.deviceId}`))
          yield* publish(previous => ({
            ...previous,
            sessions: previous.sessions.filter(session => !matchedKeys.has(`${session.threadId}|${session.platform}|${session.deviceId}`)),
          }))
          return { closedSessions: matches.length, poweredOff: false }
        }
        const deviceKeys = new Set(matches.map(session => `${session.platform}:${session.deviceId}`))
        const ending = state.sessions.filter(session => deviceKeys.has(`${session.platform}:${session.deviceId}`))
        const inventory = yield* Ref.get(inventoryRef)
        const devices = listDevices(inventory)
        const targets = [...deviceKeys].flatMap(key => {
          const match = devices.find(device => `${device.platform}:${device.id}` === key)
          return match === undefined ? [] : [match]
        })
        if (targets.length === 0) {
          return yield* Effect.fail(new DeviceNotFound({ message: `Device ${input.deviceId ?? matches[0]?.deviceId ?? ''} was not found.` }))
        }
        if (targets.some(device => device.physical)) {
          return yield* Effect.fail(new DeviceOperationFailed({ message: 'Device shutdown failed: physical devices cannot be shut down.' }))
        }
        for (const device of targets) {
          yield* stopInventoryDevice(device)
        }
        for (const device of targets) {
          yield* endViewersForDevice(device.id, 'device-closed')
          yield* agentCommands.endForDevice(device.id)
        }
        const freshInventory = yield* Ref.get(inventoryRef)
        const endingKeys = new Set(ending.map(session => `${session.threadId}|${session.platform}|${session.deviceId}`))
        yield* publish(previous => ({
          ...previous,
          devices: listDevices(freshInventory),
          sessions: previous.sessions.filter(session => !endingKeys.has(`${session.threadId}|${session.platform}|${session.deviceId}`)),
        }))

        return { closedSessions: ending.length, poweredOff: true }
      })

    const shutDown = (input: {
      readonly deviceId: DeviceId
      readonly platform: DevicePlatform
    }): Effect.Effect<{ readonly poweredOff: true }, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        const settings = yield* Ref.get(settingsRef)
        if (!settings.useDevices) {
          return yield* Effect.fail(devicesOffError())
        }
        yield* ensureListed
        const state = yield* SubscriptionRef.get(stateRef)
        const device = findDevice(state.devices, input.platform, input.deviceId)
        if (device === undefined) {
          return yield* Effect.fail(new DeviceNotFound({ message: `Device ${input.deviceId} was not found.` }))
        }
        const sessionsOnDevice = state.sessions.filter(session => session.platform === device.platform && session.deviceId === device.id)
        if (device.booted) {
          yield* stopInventoryDevice(device)
        }
        yield* endViewersForDevice(device.id, 'device-closed')
        yield* agentCommands.endForDevice(device.id)
        if (sessionsOnDevice.length > 0 || device.booted) {
          const freshInventory = yield* Ref.get(inventoryRef)
          yield* publish(previous => ({
            ...previous,
            devices: listDevices(freshInventory),
            sessions: previous.sessions.filter(session => !(session.platform === device.platform && session.deviceId === device.id)),
          }))
        }

        return { poweredOff: true as const }
      })

    const detail = (input: DeviceTargetRequest): Effect.Effect<DeviceDetail, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        const device = yield* requireOpenDevice(input)
        return yield* currentDetail(device)
      })

    const action = (input: {
      readonly threadId: string
      readonly deviceId: DeviceId
      readonly action: DeviceAction
    }): Effect.Effect<DeviceDetail, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        const device = yield* requireOpenDevice(input)
        if (!actionSupportedOn(device.platform, input.action)) {
          return yield* Effect.fail(
            new DeviceActionUnavailable({
              message: `Device action ${input.action._tag} is not supported on ${platformLabel(device.platform)}.`,
            }),
          )
        }
        const key = deviceKey(device)
        const before = yield* currentDetail(device)
        let next: DeviceDetail = before
        switch (input.action._tag) {
          case 'setAppearance':
            next = { ...next, appearance: input.action.value }
            break
          case 'setTextSize':
            next = { ...next, textSize: input.action.value }
            break
          case 'setToggle':
            next = setToggleValue(next, input.action.setting, input.action.value)
            break
          case 'setLiquidGlass':
            next = { ...next, liquidGlass: input.action.value }
            break
          case 'setColorFilter':
            next = { ...next, colorFilter: input.action.value }
            break
          case 'setOrientation':
            next = { ...next, orientation: input.action.value }
            break
          case 'setLocation':
            next = { ...next, location: { latitude: input.action.latitude, longitude: input.action.longitude } }
            break
          case 'clearLocation':
            next = device.platform === 'ios' ? { ...next, location: null } : next
            break
          case 'setPermission':
          case 'openUrl':
          case 'sendPush':
            break
          case 'launchApp':
            next = { ...next, foregroundApp: input.action.appId }
            yield* setForeground(key, input.action.appId)
            break
          case 'terminateApp':
            if (next.foregroundApp === input.action.appId) {
              next = { ...next, foregroundApp: null }
              yield* setForeground(key, null)
            }
            break
          case 'shake':
            break
          case 'setDuoFoldShape':
            next = { ...next, fold: { ...next.fold, shape: input.action.shape } }
            break
          case 'setDuoStance':
            next = { ...next, fold: { ...next.fold, stance: input.action.stance } }
            break
          case 'setFoldPosture':
            next = { ...next, fold: { ...next.fold, posture: input.action.posture } }
            break
        }
        const stored: DeviceDetail = { ...next, deviceId: device.id, platform: device.platform }
        const map = yield* Ref.get(detailRef)
        yield* Ref.set(detailRef, new Map(map).set(key, stored))
        yield* Ref.update(recordedActionsRef, recorded => [...recorded, { deviceId: device.id, platform: device.platform, action: input.action }])
        yield* appendEvent(key, `Action ${input.action._tag}`)

        return stored
      })

    const screenshot = (input: DeviceTargetRequest): Effect.Effect<Uint8Array, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        yield* requireOpenDevice(input)

        return new Uint8Array(fakeScreenshotPngFixture)
      })

    const accessibility = (input: DeviceTargetRequest) =>
      Effect.gen(function* () {
        const device = yield* requireOpenDevice(input)

        return fakeAccessibility(device)
      })

    const eventLog = (input: DeviceTargetRequest): Stream.Stream<DeviceEventLog, DeviceCockpitOperationError> =>
      Stream.unwrap(
        Effect.map(requireOpenDevice(input), device => {
          const logRef = eventLogRefs.get(deviceKey(device))
          return logRef === undefined ? Stream.succeed({ entries: [] }) : SubscriptionRef.changes(logRef)
        }),
      )

    const foregroundApp = (input: DeviceTargetRequest): Stream.Stream<DeviceForegroundApp, DeviceCockpitOperationError> =>
      Stream.unwrap(
        Effect.map(requireOpenDevice(input), device => {
          const appRef = foregroundRefs.get(deviceKey(device))
          return appRef === undefined ? Stream.succeed({ appId: null }) : SubscriptionRef.changes(appRef)
        }),
      )

    const liveTicket = (input: {
      readonly threadId: string
      readonly deviceId: DeviceId
      readonly media: LiveMedia
    }): Effect.Effect<LiveTicket, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        const settings = yield* Ref.get(settingsRef)
        if (!settings.useDevices) {
          return yield* Effect.fail(devicesOffError())
        }
        const state = yield* SubscriptionRef.get(stateRef)
        const session = state.sessions.find(
          candidate => candidate.threadId === input.threadId && (candidate.deviceId === input.deviceId || candidate.openedAs === input.deviceId),
        )
        if (session === undefined) {
          return yield* Effect.fail(new DeviceNotOpen({ message: `Device ${input.deviceId} is not open in this thread. Open it first.` }))
        }
        const now = yield* Clock.currentTimeMillis
        const ticket = yield* randomToken('live')
        const viewerId = yield* randomToken('viewer')
        const device = state.devices.find(candidate => candidate.platform === session.platform && candidate.id === session.deviceId)
        const record: FakeViewerRecord = {
          ticket,
          viewerId,
          threadId: session.threadId,
          deviceId: session.deviceId,
          platform: session.platform,
          detailKey: device === undefined ? `${session.platform}:${session.deviceId}` : deviceKey(device),
          media: input.media,
          expiresAt: now + LIVE_TICKET_TTL_MS,
          state: emptyLiveViewerInputState,
          connected: false,
          endReason: null,
        }
        yield* Ref.update(viewersRef, viewers => new Map(viewers).set(viewerId, record))

        return {
          ticket,
          viewerId,
          expiresAt: record.expiresAt,
          maxStreamMs,
          media: input.media,
        }
      })

    const liveVideo = (ticket: string): Stream.Stream<Uint8Array, DeviceCockpitOperationError> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const state = yield* SubscriptionRef.get(stateRef)
          const outcome = yield* Ref.modify<
            ReadonlyMap<string, FakeViewerRecord>,
            { readonly _tag: 'ok'; readonly record: FakeViewerRecord } | { readonly _tag: 'failed'; readonly error: LiveTicketRefused }
          >(viewersRef, viewers => {
            const record = [...viewers.values()].find(viewer => viewer.ticket === ticket)
            if (record === undefined) {
              return [{ _tag: 'failed', error: new LiveTicketRefused({ reason: 'unknown', message: 'This live video ticket is not valid.' }) }, viewers]
            }
            if (record.endReason !== null) {
              return [{ _tag: 'failed', error: new LiveTicketRefused({ reason: 'ended', message: 'This live video ticket has ended.' }) }, viewers]
            }
            if (now >= record.expiresAt) {
              return [
                { _tag: 'failed', error: new LiveTicketRefused({ reason: 'expired', message: 'This live video ticket has expired. Ask for a new one.' }) },
                viewers,
              ]
            }
            if (record.connected) {
              return [
                { _tag: 'failed', error: new LiveTicketRefused({ reason: 'used', message: 'This live video ticket has already opened a stream.' }) },
                viewers,
              ]
            }
            if (!state.sessions.some(session => session.threadId === record.threadId && session.deviceId === record.deviceId)) {
              return [
                { _tag: 'failed', error: new LiveTicketRefused({ reason: 'not-open', message: 'The device is no longer open in this thread.' }) },
                viewers,
              ]
            }
            const connected = { ...record, connected: true }
            return [{ _tag: 'ok', record: connected }, new Map(viewers).set(record.viewerId, connected)]
          })
          if (outcome._tag === 'failed') {
            return yield* Effect.fail(outcome.error)
          }
          const record = outcome.record
          const streamStartedAt = yield* Clock.currentTimeMillis

          const deadline = streamStartedAt + maxStreamMs
          const baseMicros = Math.trunc(streamStartedAt * 1000)
          return Stream.callback<Uint8Array>(queue =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() => endViewer(record.viewerId).pipe(Effect.ignore))
              const fiber = yield* Effect.forkScoped(
                Effect.gen(function* () {
                  let emittedIndex = 0
                  let mediaIndex = 0
                  let sentOrientation: DeviceOrientation | null = null
                  while (true) {
                    const timeNow = yield* Clock.currentTimeMillis
                    const timestamp = baseMicros + emittedIndex * 33_333
                    if (timeNow >= deadline) {
                      yield* Queue.offer(queue, encodeLiveFrame({ _tag: 'end', flags: 0, timestamp, reason: 'max-lifetime' }))
                      yield* Queue.end(queue)
                      return
                    }
                    const viewer = (yield* Ref.get(viewersRef)).get(record.viewerId)
                    if (viewer === undefined || viewer.endReason !== null) {
                      yield* Queue.offer(queue, encodeLiveFrame({ _tag: 'end', flags: 0, timestamp, reason: viewer?.endReason ?? 'stream-failed' }))
                      yield* Queue.end(queue)
                      return
                    }
                    const latestState = yield* SubscriptionRef.get(stateRef)
                    if (!latestState.sessions.some(session => session.threadId === record.threadId && session.deviceId === record.deviceId)) {
                      yield* Queue.offer(queue, encodeLiveFrame({ _tag: 'end', flags: 0, timestamp, reason: 'device-closed' }))
                      yield* Queue.end(queue)
                      return
                    }
                    const detailMap = yield* Ref.get(detailRef)
                    const orientation = detailMap.get(record.detailKey)?.orientation ?? 'portrait'
                    let frame: LiveFrame
                    if (sentOrientation !== orientation) {
                      sentOrientation = orientation
                      frame = {
                        _tag: 'screen',
                        flags: 0,
                        timestamp,
                        screen: {
                          width: FAKE_LIVE_WIDTH,
                          height: FAKE_LIVE_HEIGHT,
                          orientation,
                          quarterTurns: quarterTurnsForOrientation(orientation),
                          inputAvailable: true,
                          inputUnavailableReason: null,
                        },
                      }
                    } else if (record.media === 'jpeg') {
                      frame = { _tag: 'jpeg', flags: 0, timestamp, payload: fakeLiveJpegFixture }
                    } else if (mediaIndex === 0) {
                      mediaIndex += 1
                      frame = { _tag: 'decoder', flags: 0, timestamp, decoder: { codec: FAKE_LIVE_CODEC } }
                    } else {
                      const offset = mediaIndex - 1
                      mediaIndex += 1
                      const position = offset % (fakeH264Frames.length + 1)
                      if (position === fakeH264Frames.length) {
                        frame = { _tag: 'decoder', flags: 0, timestamp, decoder: { codec: FAKE_LIVE_CODEC } }
                      } else {
                        const clip = fakeH264Frames[position]
                        if (clip === undefined) {
                          yield* Queue.end(queue)
                          return
                        }
                        frame = { _tag: clip.kind, flags: clip.kind === 'key' ? 1 : 0, timestamp, payload: clip.payload }
                      }
                    }
                    yield* Queue.offer(queue, encodeLiveFrame(frame))
                    emittedIndex += 1
                    // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- virtual fake frame interval, advanced by TestClock in tests
                    yield* Effect.sleep(Duration.millis(FAKE_LIVE_FRAME_INTERVAL_MS))
                  }
                }),
              )
              yield* Effect.addFinalizer(() => Fiber.interrupt(fiber).pipe(Effect.ignore))
            }),
          )
        }),
      )

    const liveInput = (input: LiveInputBatch): Effect.Effect<LiveInputAck, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        const settings = yield* Ref.get(settingsRef)
        if (!settings.useDevices) {
          return yield* Effect.fail(devicesOffError())
        }
        const now = yield* Clock.currentTimeMillis
        const state = yield* SubscriptionRef.get(stateRef)
        const openSessions = new Set(state.sessions.map(session => `${session.threadId}|${session.deviceId}`))
        type LiveInputOutcome = { readonly _tag: 'failed'; readonly error: LiveInputRefused } | { readonly _tag: 'accepted' }
        const outcome = yield* Ref.modify<ReadonlyMap<string, FakeViewerRecord>, LiveInputOutcome>(viewersRef, viewers => {
          const record = viewers.get(input.viewerId)
          if (record === undefined) {
            return [{ _tag: 'failed', error: new LiveInputRefused({ reason: 'unknown-viewer', message: 'No live viewer matches this viewerId.' }) }, viewers]
          }
          if (record.endReason !== null) {
            return [{ _tag: 'failed', error: new LiveInputRefused({ reason: 'viewer-ended', message: 'This live viewer has ended.' }) }, viewers]
          }
          if (!openSessions.has(`${record.threadId}|${record.deviceId}`)) {
            return [
              { _tag: 'failed', error: new LiveInputRefused({ reason: 'session-gone', message: 'The device session for this viewer is gone.' }) },
              viewers,
            ]
          }
          if (!record.connected && now >= record.expiresAt) {
            return [{ _tag: 'failed', error: new LiveInputRefused({ reason: 'expired', message: 'This live viewer ticket has expired.' }) }, viewers]
          }
          if (viewerBatchIsStale(record.state, input.batchSeq)) {
            return [
              {
                _tag: 'failed',
                error: new LiveInputRefused({
                  reason: 'stale-batch',
                  message: `Batch ${input.batchSeq} is not newer than the last accepted batch.`,
                }),
              },
              viewers,
            ]
          }
          const nextState = applyLiveInputEvents(record.state, input.batchSeq, input.events)
          return [{ _tag: 'accepted' }, new Map(viewers).set(input.viewerId, { ...record, state: nextState })]
        })
        if (outcome._tag === 'failed') {
          return yield* Effect.fail(outcome.error)
        }
        yield* Ref.update(recordedInputBatchesRef, batches => [...batches, { viewerId: input.viewerId, batchSeq: input.batchSeq, events: input.events }])
        const rotationCount = input.events.filter(event => event._tag === 'rotate').length
        if (rotationCount > 0) {
          const viewers = yield* Ref.get(viewersRef)
          const record = viewers.get(input.viewerId)
          if (record !== undefined) {
            const map = yield* Ref.get(detailRef)
            const detail = map.get(record.detailKey)
            if (detail !== undefined) {
              let orientation = detail.orientation ?? 'portrait'
              for (let index = 0; index < rotationCount; index += 1) {
                orientation = nextFakeOrientation(orientation)
              }
              yield* Ref.set(detailRef, new Map(map).set(record.detailKey, { ...detail, orientation }))
            }
          }
        }

        return { batchSeq: input.batchSeq }
      })

    const saveSettings = (patch: DeviceCockpitSettingsPatch): Effect.Effect<DeviceCockpitSettings, DeviceCockpitOperationError> =>
      Effect.gen(function* () {
        const previous = yield* Ref.get(settingsRef)
        const next = applySettingsPatch(previous, patch)
        yield* Ref.set(settingsRef, next)
        let published = false
        if (previous.useDevices && !next.useDevices) {
          yield* endAllViewers('devices-off')
          yield* agentCommands.endAll
          yield* publish(state => ({
            ...state,
            service: { state: 'disabled', detail: null },
            platforms: offPlatforms,
            devices: [],
            starting: [],
            sessions: [],
          }))
          published = true
        } else if (!previous.useDevices && next.useDevices) {
          yield* publish(state => ({ ...state, service: { state: 'idle', detail: null } }))
          published = true
        }
        if (previous.agentAccess && !next.agentAccess) {
          yield* agentCommands.endAll
        }
        const newlyRefusedProject = Object.entries(next.projectAgentAccess).some(
          ([project, allowed]) => allowed === false && previous.projectAgentAccess[project] !== false,
        )
        if (newlyRefusedProject) {
          yield* agentCommands.endAll
        }
        if (!published) {
          yield* publish(state => state)
        }

        return next
      })

    const resolveBehavior = (previous: FakeOperationBehavior, next: Partial<FakeOperationBehavior>): FakeOperationBehavior => ({
      delayMs: next.delayMs ?? previous.delayMs,
      failure: next.failure === undefined ? previous.failure : next.failure,
    })

    const state: Effect.Effect<DeviceCockpitState> = SubscriptionRef.get(stateRef)

    return {
      status: Effect.succeed(offDeviceServiceStatus),
      state,
      watchState: SubscriptionRef.changes(stateRef),
      refresh,
      open,
      close,
      shutDown,
      detail,
      action,
      screenshot,
      accessibility,
      eventLog,
      foregroundApp,
      readSettings: Ref.get(settingsRef),
      saveSettings,
      liveTicket,
      liveVideo,
      liveInput,
      tools,
      agentCommands,
      setStartBehavior: behavior => Ref.update(startBehaviorRef, previous => resolveBehavior(previous, behavior)),
      setStopBehavior: behavior => Ref.update(stopBehaviorRef, previous => resolveBehavior(previous, behavior)),
      setDeviceBooted,
      recordedInputBatches: Ref.get(recordedInputBatchesRef),
      recordedInputReleases: Ref.get(recordedInputReleasesRef),
      recordedActions: Ref.get(recordedActionsRef),
      endViewer,
    }
  })
