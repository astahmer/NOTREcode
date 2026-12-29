import { Clock, Deferred, Duration, Effect, Exit, Fiber, Option, Queue, Ref, Scope, Semaphore, Stream, SubscriptionRef } from 'effect'
import type { FileSystem, Path } from 'effect'
import { actionSupportedOn } from '../domain/device-actions.ts'
import type { AgentCommandBinding } from '../domain/device-agent.ts'
import type { DeviceAction } from '../domain/device-actions.ts'
import type { DeviceDetail } from '../domain/device-detail.ts'
import {
  DeviceActionUnavailable,
  DeviceNotFound,
  DeviceNotOpen,
  DeviceOperationFailed,
  DevicePlatformUnavailable,
  LiveInputRefused,
  LiveTicketRefused,
  devicesOffError,
} from '../domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import type { AccessibilitySnapshot, DeviceEventLog, DeviceEventLogEntry, DeviceForegroundApp } from '../domain/device-info.ts'
import { DEVICE_EVENT_LOG_LIMIT } from '../domain/device-info.ts'
import type { LiveInputAck, LiveInputBatch, LiveInputEvent, LiveViewerInputState } from '../domain/device-input.ts'
import { applyLiveInputEvents, emptyLiveViewerInputState, releaseLiveViewerInput, viewerBatchIsStale } from '../domain/device-input.ts'
import type { LiveMedia, LiveTicket } from '../domain/device-live.ts'
import { LIVE_STREAM_MAX_MS, LIVE_TICKET_TTL_MS, encodeLiveFrame } from '../domain/device-live.ts'
import type { DeviceCockpitSettings, DeviceCockpitSettingsPatch } from '../domain/device-settings.ts'
import type { DeviceCockpitState, DevicePlatforms, DeviceSession, OpenedBy, PlatformSupport, ServiceStatus } from '../domain/device-state.ts'
import { offPlatforms } from '../domain/device-state.ts'
import type { DeviceToolProgresses, DeviceToolProgress } from '../domain/device-tools.ts'
import { missingDeviceToolProgresses } from '../domain/device-tools.ts'
import type { Device, DeviceId, DevicePlatform } from '../domain/device-values.ts'
import { platformLabel } from '../domain/device-values.ts'
import type { AgentCommandsShape } from './agent-commands.ts'
import type { DeviceHubShape } from './device-hub.ts'
import type { DevicePlatformShape } from './device-platform.ts'
import type { DeviceServiceShape, OpenServiceRequest } from './device-service.ts'
import type { DeviceSettingsStoreShape } from './device-settings-store.ts'
import { makeDeviceSettingsStore } from './device-settings-store.ts'
import type { DeviceToolsShape } from './device-tools.ts'

export interface RealDeviceServiceOptions {
  readonly dataDir: string
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly tools: DeviceToolsShape
  readonly hub: DeviceHubShape
  readonly platformIos: DevicePlatformShape
  readonly platformAndroid: DevicePlatformShape
  readonly agentCommands: AgentCommandsShape
  readonly settingsStore?: DeviceSettingsStoreShape
  readonly maxStreamMs?: number
}

export interface RealDeviceServiceShape extends DeviceServiceShape {
  readonly stop: Effect.Effect<void>
}

export const makeNoopAgentCommands = (): AgentCommandsShape => {
  const unavailable = Effect.fail(new DeviceOperationFailed({ message: 'Agent commands are not available yet.' }))
  return {
    active: Effect.succeed<ReadonlyArray<AgentCommandBinding>>([]),
    create: () => unavailable,
    endForThread: () => Effect.succeed<ReadonlyArray<AgentCommandBinding>>([]),
    endForDevice: () => Effect.succeed<ReadonlyArray<AgentCommandBinding>>([]),
    endForSession: () => Effect.succeed<ReadonlyArray<AgentCommandBinding>>([]),
    endAll: Effect.succeed<ReadonlyArray<AgentCommandBinding>>([]),
  }
}

export type ViewerEndReason = 'max-lifetime' | 'device-closed' | 'devices-off' | 'viewer-left' | 'stream-failed'

interface ViewerRecord {
  readonly ticket: string
  readonly viewerId: string
  readonly threadId: string
  readonly deviceId: DeviceId
  readonly platform: DevicePlatform
  readonly media: LiveMedia
  readonly expiresAt: number
  readonly inputState: LiveViewerInputState
  readonly claimed: boolean
  readonly connected: boolean
  readonly endSignal: Deferred.Deferred<ViewerEndReason>
}

interface ViewerTombstone {
  readonly kind: 'ended' | 'expired'
  readonly at: number
}

interface TicketTombstone {
  readonly reason: 'ended' | 'expired'
  readonly at: number
}

const TOMBSTONE_RETENTION_MS = 10 * 60_000

const notOpenMessage = (deviceId: DeviceId): string => `Device ${deviceId} is not open in this thread. Open it first.`

const NO_EVENT_LOG_ENTRIES: ReadonlyArray<DeviceEventLogEntry> = []

const findListedDevice = (devices: ReadonlyArray<Device>, platform: DevicePlatform, deviceId: DeviceId): Device | undefined =>
  devices.find(
    device =>
      device.platform === platform &&
      (device.id === deviceId || (device.platform === 'android' && !device.physical && device.booted && device.name === deviceId)),
  )

const toolProgressKey = (progress: DeviceToolProgresses): string => JSON.stringify(progress)

const hasRevokedProjectChoice = (previous: DeviceCockpitSettings, next: DeviceCockpitSettings): boolean => {
  for (const [projectId, allowed] of Object.entries(next.projectAgentAccess)) {
    if (!allowed && previous.projectAgentAccess[projectId] !== false) {
      return true
    }
  }
  if (!next.agentAccess) {
    for (const projectId of Object.keys(previous.projectAgentAccess)) {
      if (!(projectId in next.projectAgentAccess)) {
        return true
      }
    }
  }
  return false
}

const listPlatform = Effect.fn('platform list')(function* (platform: DevicePlatformShape) {
  const availability = yield* platform.availability.pipe(
    Effect.catch(error =>
      Effect.succeed({
        available: false,
        reason: error.message,
        listIncomplete: false,
      } satisfies PlatformSupport),
    ),
  )
  if (!availability.available) {
    return {
      support: { available: false, reason: availability.reason, listIncomplete: false } satisfies PlatformSupport,
      devices: [],
      incomplete: false,
    }
  }
  const listed = yield* platform.list.pipe(
    Effect.catch(error =>
      Effect.succeed({
        devices: [],
        incomplete: true,
        detail: error.message,
      }),
    ),
  )

  return {
    support: {
      available: true,
      reason: listed.incomplete ? listed.detail : availability.reason,
      listIncomplete: listed.incomplete,
    } satisfies PlatformSupport,
    devices: listed.devices,
    incomplete: listed.incomplete,
  }
})

export const makeRealDeviceService = Effect.fn('real device service make')(function* (
  options: RealDeviceServiceOptions,
): Effect.fn.Return<RealDeviceServiceShape, DeviceOperationFailed> {
  const { dataDir, fs, path, tools, hub, platformIos, platformAndroid, agentCommands } = options
  const platformFor = (platform: DevicePlatform): DevicePlatformShape => (platform === 'ios' ? platformIos : platformAndroid)

  const settingsStore = options.settingsStore ?? (yield* makeDeviceSettingsStore({ dataDir, fs, path }))
  const initialSettings = yield* settingsStore.read
  const settingsRef = yield* Ref.make<DeviceCockpitSettings>(initialSettings.settings)
  const viewersRef = yield* Ref.make<ReadonlyMap<string, ViewerRecord>>(new Map())
  const viewerTombstonesRef = yield* Ref.make<ReadonlyMap<string, ViewerTombstone>>(new Map())
  const ticketTombstonesRef = yield* Ref.make<ReadonlyMap<string, TicketTombstone>>(new Map())
  const lifecycleLock = yield* Semaphore.make(1)
  const settingsLock = yield* Semaphore.make(1)
  const watchScope = yield* Scope.make()
  const generationRef = yield* Ref.make(0)
  const deviceLocksRef = yield* Ref.make<ReadonlyMap<string, Semaphore.Semaphore>>(new Map())
  const activeRefreshRef = yield* Ref.make<{ readonly deferred: Deferred.Deferred<DeviceCockpitState, DeviceCockpitOperationError> } | null>(null)
  const wrongChecksumHandledRef = yield* Ref.make(false)
  const initialRevision = yield* Clock.currentTimeMillis
  const initialTools = yield* Stream.runHead(tools.changes).pipe(
    Effect.orElseSucceed(() => Option.none<DeviceToolProgresses>()),
    Effect.map(option => (Option.isSome(option) ? option.value : missingDeviceToolProgresses)),
  )

  const initialStatus: ServiceStatus = initialSettings.unreadable
    ? {
        state: 'disabled',
        detail: 'Device settings could not be read, so devices are off. Save settings to replace the file.',
      }
    : initialSettings.settings.useDevices
      ? { state: 'idle', detail: null }
      : { state: 'disabled', detail: null }
  const initialPlatforms: DevicePlatforms =
    initialSettings.settings.useDevices && !initialSettings.unreadable
      ? {
          ios: { available: false, reason: 'Devices have not been listed yet.', listIncomplete: false },
          android: { available: false, reason: 'Devices have not been listed yet.', listIncomplete: false },
        }
      : offPlatforms
  const stateRef = yield* SubscriptionRef.make<DeviceCockpitState>({
    revision: initialRevision,
    service: initialStatus,
    platforms: initialPlatforms,
    devices: [],
    starting: [],
    sessions: [],
    tools: initialTools,
  })

  const publish = (change: (state: DeviceCockpitState) => DeviceCockpitState) =>
    SubscriptionRef.updateAndGet(stateRef, state => ({ ...change(state), revision: state.revision + 1 }))

  const noSessionInState = (threadId: string, deviceId: DeviceId): Effect.Effect<boolean> =>
    Effect.map(
      SubscriptionRef.get(stateRef),
      state => !state.sessions.some(session => session.threadId === threadId && (session.deviceId === deviceId || session.openedAs === deviceId)),
    )

  const noDeviceSessionInState = (deviceId: DeviceId): Effect.Effect<boolean> =>
    Effect.map(SubscriptionRef.get(stateRef), state => !state.sessions.some(session => session.deviceId === deviceId || session.openedAs === deviceId))

  const deviceLock = (platform: DevicePlatform, deviceId: string): Effect.Effect<Semaphore.Semaphore> =>
    Effect.gen(function* () {
      const key = `${platform}:${deviceId}`
      const existing = (yield* Ref.get(deviceLocksRef)).get(key)
      if (existing !== undefined) {
        return existing
      }
      const created = yield* Semaphore.make(1)
      return yield* Ref.modify(deviceLocksRef, locks => {
        const current = locks.get(key)
        if (current !== undefined) {
          return [current, locks] as const
        }
        return [created, new Map(locks).set(key, created)] as const
      })
    })

  const pruneTombstones = (now: number) =>
    Effect.gen(function* () {
      yield* Ref.update(viewerTombstonesRef, map => {
        const next = new Map<string, ViewerTombstone>()
        for (const [id, tombstone] of map) {
          if (now - tombstone.at <= TOMBSTONE_RETENTION_MS) {
            next.set(id, tombstone)
          }
        }
        return next
      })
      yield* Ref.update(ticketTombstonesRef, map => {
        const next = new Map<string, TicketTombstone>()
        for (const [ticket, tombstone] of map) {
          if (now - tombstone.at <= TOMBSTONE_RETENTION_MS) {
            next.set(ticket, tombstone)
          }
        }
        return next
      })
    })

  const removeViewer = (viewerId: string, tombstoneKind: 'ended' | 'expired', notifyEndReason: ViewerEndReason | null): Effect.Effect<void> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      type RemoveOutcome =
        | { readonly _tag: 'none' }
        | { readonly _tag: 'removed'; readonly record: ViewerRecord; readonly released: ReturnType<typeof releaseLiveViewerInput> }
      const outcome = yield* Ref.modify<ReadonlyMap<string, ViewerRecord>, RemoveOutcome>(viewersRef, viewers => {
        const record = viewers.get(viewerId)
        if (record === undefined) {
          return [{ _tag: 'none' }, viewers]
        }
        const released = releaseLiveViewerInput(record.inputState)
        const next = new Map(viewers)
        next.delete(viewerId)
        return [{ _tag: 'removed', record: { ...record, inputState: released.state }, released }, next]
      })
      if (outcome._tag === 'none') {
        return
      }
      yield* Ref.update(viewerTombstonesRef, map => new Map(map).set(viewerId, { kind: tombstoneKind, at: now }))
      yield* Ref.update(ticketTombstonesRef, map =>
        new Map(map).set(outcome.record.ticket, { reason: tombstoneKind === 'expired' ? 'expired' : 'ended', at: now }),
      )
      if (notifyEndReason !== null) {
        yield* Deferred.succeed(outcome.record.endSignal, notifyEndReason).pipe(Effect.ignore)
      }
      if (outcome.released.events.length > 0) {
        const platform = platformFor(outcome.record.platform)
        yield* platform.input(outcome.record.deviceId, outcome.released.events).pipe(Effect.ignore)
      }
      yield* pruneTombstones(now)
    })

  const endViewer = (viewerId: string, reason: ViewerEndReason): Effect.Effect<void> => removeViewer(viewerId, 'ended', reason)

  const expireViewer = (viewerId: string): Effect.Effect<void> => removeViewer(viewerId, 'expired', null)

  const expireUnusedViewers = (now: number): Effect.Effect<void> =>
    Effect.gen(function* () {
      const viewers = yield* Ref.get(viewersRef)
      for (const record of viewers.values()) {
        if (!record.claimed && now >= record.expiresAt) {
          yield* expireViewer(record.viewerId)
        }
      }
      yield* pruneTombstones(now)
    })

  const endViewersWhere = (predicate: (record: ViewerRecord) => boolean, reason: ViewerEndReason): Effect.Effect<void> =>
    Effect.gen(function* () {
      const viewers = yield* Ref.get(viewersRef)
      for (const record of viewers.values()) {
        if (predicate(record)) {
          yield* endViewer(record.viewerId, reason)
        }
      }
    })

  const endAllViewers = (reason: ViewerEndReason) => endViewersWhere(() => true, reason)
  const endViewersForDevice = (deviceId: DeviceId, reason: ViewerEndReason) => endViewersWhere(record => record.deviceId === deviceId, reason)
  const endViewersForSession = (threadId: string, deviceId: DeviceId, reason: ViewerEndReason) =>
    endViewersWhere(record => record.threadId === threadId && record.deviceId === deviceId, reason)

  const fatalStop: Effect.Effect<void> = Effect.uninterruptible(
    Effect.gen(function* () {
      yield* Semaphore.withPermit(lifecycleLock)(
        Effect.gen(function* () {
          yield* Ref.update(generationRef, value => value + 1)
          yield* endAllViewers('device-closed')
          yield* publish(state => ({
            ...state,
            service: {
              state: 'failed',
              detail: 'The Android phone helper did not match its checksum, so devices stopped. Check this computer’s network connection and try again.',
            },
            platforms: offPlatforms,
            devices: [],
            starting: [],
            sessions: [],
          }))
        }),
      )
      yield* agentCommands.endAll.pipe(Effect.ignore)
      yield* hub.stop.pipe(Effect.ignore)
    }),
  )

  const refreshOnce: Effect.Effect<DeviceCockpitState, DeviceCockpitOperationError> = Effect.gen(function* () {
    const generation = yield* Ref.get(generationRef)
    const settings = yield* Ref.get(settingsRef)
    if (!settings.useDevices) {
      return yield* Effect.fail(devicesOffError())
    }
    const hubStatus = yield* hub.ensureReady
    if (hubStatus.state === 'failed') {
      yield* Semaphore.withPermit(lifecycleLock)(
        Effect.gen(function* () {
          if ((yield* Ref.get(generationRef)) === generation) {
            yield* publish(state => ({ ...state, service: hubStatus }))
          }
        }),
      )
      return yield* Effect.fail(new DeviceOperationFailed({ message: hubStatus.detail ?? 'The device hub could not start.' }))
    }
    if (hubStatus.state === 'starting' || hubStatus.state === 'installing') {
      yield* Semaphore.withPermit(lifecycleLock)(publish(state => (state.service.state === 'ready' ? state : { ...state, service: hubStatus })))
    }
    const [iosResult, androidResult] = yield* Effect.all([listPlatform(platformIos), listPlatform(platformAndroid)], {
      concurrency: 'unbounded',
    })
    return yield* Semaphore.withPermit(lifecycleLock)(
      Effect.gen(function* () {
        const settingsNow = yield* Ref.get(settingsRef)
        if (!settingsNow.useDevices) {
          return yield* Effect.fail(devicesOffError())
        }
        if ((yield* Ref.get(generationRef)) !== generation) {
          return yield* Effect.fail(new DeviceOperationFailed({ message: 'Device support stopped while the device list was loading. Refresh again.' }))
        }
        const before = yield* SubscriptionRef.get(stateRef)
        const mergeIncomplete = (
          platform: DevicePlatform,
          result: { readonly devices: ReadonlyArray<Device>; readonly incomplete: boolean },
        ): ReadonlyArray<Device> => {
          if (!result.incomplete) {
            return result.devices
          }
          const received = new Set(result.devices.map(device => device.id))
          return [...result.devices, ...before.devices.filter(device => device.platform === platform && !received.has(device.id))]
        }
        const iosDevices = mergeIncomplete('ios', iosResult)
        const androidDevices = mergeIncomplete('android', androidResult)
        const platforms: DevicePlatforms = {
          ios: iosResult.support,
          android: androidResult.support,
        }
        return yield* publish(state => ({
          ...state,
          service: { state: 'ready', detail: null },
          platforms,
          devices: [...iosDevices, ...androidDevices],
        }))
      }),
    )
  })

  const refresh: Effect.Effect<DeviceCockpitState, DeviceCockpitOperationError> = Effect.gen(function* () {
    const deferred: Deferred.Deferred<DeviceCockpitState, DeviceCockpitOperationError> = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const fresh = yield* Deferred.make<DeviceCockpitState, DeviceCockpitOperationError>()
        type Claim =
          | { readonly created: false; readonly deferred: Deferred.Deferred<DeviceCockpitState, DeviceCockpitOperationError> }
          | { readonly created: true; readonly deferred: Deferred.Deferred<DeviceCockpitState, DeviceCockpitOperationError> }
        const claim = yield* Ref.modify<{ readonly deferred: Deferred.Deferred<DeviceCockpitState, DeviceCockpitOperationError> } | null, Claim>(
          activeRefreshRef,
          current => {
            if (current !== null) {
              return [{ created: false, deferred: current.deferred }, current]
            }
            return [{ created: true, deferred: fresh }, { deferred: fresh }]
          },
        )
        if (claim.created) {
          const runner = Effect.gen(function* () {
            const outcome = yield* Effect.exit(refreshOnce)
            yield* Ref.update(activeRefreshRef, current => (current !== null && current.deferred === fresh ? null : current))
            yield* Deferred.done(fresh, outcome).pipe(Effect.ignore)
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                yield* Ref.update(activeRefreshRef, current => (current !== null && current.deferred === fresh ? null : current))
                yield* Deferred.fail(fresh, new DeviceOperationFailed({ message: 'Refreshing devices was interrupted.' })).pipe(Effect.ignore)
              }),
            ),
          )
          yield* Effect.forkIn(runner, watchScope)
        }

        return claim.deferred
      }),
    )
    return yield* Deferred.await(deferred)
  })

  const open = (input: OpenServiceRequest & { readonly openedBy: OpenedBy }): Effect.Effect<DeviceSession, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const settings = yield* Ref.get(settingsRef)
      if (!settings.useDevices) {
        return yield* Effect.fail(devicesOffError())
      }
      let listed = yield* SubscriptionRef.get(stateRef)
      let initialDevice = findListedDevice(listed.devices, input.platform, input.deviceId)
      if (listed.service.state !== 'ready' || initialDevice === undefined) {
        listed = yield* refresh
        initialDevice = findListedDevice(listed.devices, input.platform, input.deviceId)
      }
      const platformSupport = listed.platforms[input.platform]
      if (!platformSupport.available) {
        return yield* Effect.fail(
          new DevicePlatformUnavailable({
            message: `${platformLabel(input.platform)} devices are unavailable: ${platformSupport.reason ?? 'Platform unavailable.'}`,
          }),
        )
      }
      if (initialDevice === undefined) {
        return yield* Effect.fail(new DeviceNotFound({ message: `Device ${input.deviceId} was not found.` }))
      }
      const lockKeyId = initialDevice.platform === 'android' && !initialDevice.physical ? initialDevice.name : initialDevice.id
      const lock = yield* deviceLock(initialDevice.platform, lockKeyId)
      return yield* Semaphore.withPermit(lock)(
        Effect.gen(function* () {
          const settingsAtLock = yield* Ref.get(settingsRef)
          if (!settingsAtLock.useDevices) {
            return yield* Effect.fail(devicesOffError())
          }
          const generation = yield* Ref.get(generationRef)
          const latest = yield* SubscriptionRef.get(stateRef)
          const latestSupport = latest.platforms[input.platform]
          if (!latestSupport.available) {
            return yield* Effect.fail(
              new DevicePlatformUnavailable({
                message: `${platformLabel(input.platform)} devices are unavailable: ${latestSupport.reason ?? 'Platform unavailable.'}`,
              }),
            )
          }
          const device = findListedDevice(latest.devices, input.platform, input.deviceId) ?? initialDevice
          const startingEntry = {
            threadId: input.threadId,
            deviceId: device.id,
            platform: device.platform,
            name: device.name,
          }
          const platform = platformFor(device.platform)
          const finishOpen = Effect.gen(function* () {
            if (!device.booted) {
              yield* publish(state => ({
                ...state,
                starting: [
                  ...state.starting.filter(entry => !(entry.threadId === input.threadId && entry.deviceId === device.id && entry.platform === device.platform)),
                  startingEntry,
                ],
              }))
            }
            const started = yield* platform.start({ deviceId: device.id, name: device.name, booted: device.booted })
            const openedAs: DeviceId | undefined = started.id !== device.id ? device.id : undefined
            return yield* Semaphore.withPermit(lifecycleLock)(
              Effect.gen(function* () {
                const settingsNow = yield* Ref.get(settingsRef)
                if (!settingsNow.useDevices) {
                  return yield* Effect.fail(devicesOffError())
                }
                if ((yield* Ref.get(generationRef)) !== generation) {
                  return yield* Effect.fail(new DeviceOperationFailed({ message: 'Device support stopped before the device could be opened.' }))
                }
                const now = yield* Clock.currentTimeMillis
                const currentState = yield* SubscriptionRef.get(stateRef)
                const devicesWithStarted = (devices: ReadonlyArray<Device>) => [
                  ...devices.filter(candidate => !(candidate.platform === started.platform && (candidate.id === started.id || candidate.id === device.id))),
                  started,
                ]
                if (
                  !device.booted &&
                  !currentState.starting.some(entry => entry.threadId === input.threadId && entry.deviceId === device.id && entry.platform === device.platform)
                ) {
                  yield* publish(state => ({
                    ...state,
                    devices: devicesWithStarted(state.devices),
                  }))
                  return yield* Effect.fail(new DeviceOperationFailed({ message: 'The device was closed before it finished starting.' }))
                }
                const existing = currentState.sessions.find(
                  session =>
                    session.threadId === input.threadId &&
                    session.platform === input.platform &&
                    (session.deviceId === started.id || (openedAs !== undefined && (session.openedAs === openedAs || session.deviceId === openedAs))),
                )
                const openedAsFinal = openedAs ?? existing?.openedAs
                const keepOpenedAt = existing !== undefined && existing.openedBy === input.openedBy && device.booted
                const session: DeviceSession = {
                  threadId: input.threadId,
                  deviceId: started.id,
                  platform: input.platform,
                  openedAt: keepOpenedAt ? existing.openedAt : now,
                  openedBy: input.openedBy,
                  ...(openedAsFinal === undefined ? null : { openedAs: openedAsFinal }),
                }
                yield* publish(state => ({
                  ...state,
                  devices: devicesWithStarted(state.devices),
                  starting: state.starting.filter(
                    entry => !(entry.threadId === input.threadId && entry.deviceId === device.id && entry.platform === input.platform),
                  ),
                  sessions: [
                    ...state.sessions.filter(
                      candidate =>
                        !(
                          candidate.threadId === input.threadId &&
                          candidate.platform === input.platform &&
                          (candidate.deviceId === started.id ||
                            (openedAsFinal !== undefined && candidate.openedAs === openedAsFinal) ||
                            (openedAs !== undefined && candidate.deviceId === openedAs))
                        ),
                    ),
                    session,
                  ],
                }))

                return session
              }),
            )
          })
          if (device.booted) {
            return yield* finishOpen
          }
          return yield* Effect.ensuring(
            finishOpen,
            publish(state => ({
              ...state,
              starting: state.starting.filter(
                entry => !(entry.threadId === input.threadId && entry.deviceId === device.id && entry.platform === device.platform),
              ),
            })).pipe(Effect.ignore),
          )
        }),
      )
    })

  const close = (input: {
    readonly threadId: string
    readonly deviceId?: DeviceId
    readonly shutdown?: boolean
  }): Effect.Effect<{ readonly closedSessions: number; readonly poweredOff: boolean }, DeviceCockpitOperationError> =>
    Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        const generation = yield* Ref.get(generationRef)
        if (input.shutdown !== true) {
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const matches = yield* Semaphore.withPermit(lifecycleLock)(
                Effect.gen(function* () {
                  const state = yield* SubscriptionRef.get(stateRef)
                  const matched = state.sessions.filter(
                    session =>
                      session.threadId === input.threadId &&
                      (input.deviceId === undefined || session.deviceId === input.deviceId || session.openedAs === input.deviceId),
                  )
                  const matchesStarting = (entry: DeviceCockpitState['starting'][number]): boolean =>
                    entry.threadId === input.threadId && (input.deviceId === undefined || entry.deviceId === input.deviceId)
                  const matchedStarting = state.starting.filter(matchesStarting)
                  if (matched.length === 0 && matchedStarting.length === 0) {
                    return matched
                  }
                  for (const session of matched) {
                    yield* endViewersForSession(session.threadId, session.deviceId, 'device-closed')
                  }
                  const keys = new Set(matched.map(session => `${session.threadId}|${session.platform}|${session.deviceId}`))
                  yield* publish(previous => ({
                    ...previous,
                    sessions: previous.sessions.filter(session => !keys.has(`${session.threadId}|${session.platform}|${session.deviceId}`)),
                    starting: previous.starting.filter(entry => !matchesStarting(entry)),
                  }))

                  return matched
                }),
              )
              for (const session of matches) {
                yield* agentCommands.endForSession(session.threadId, session.deviceId, noSessionInState(session.threadId, session.deviceId)).pipe(Effect.ignore)
              }

              return { closedSessions: matches.length, poweredOff: false }
            }),
          )
        }
        const plan = yield* restore(
          Semaphore.withPermit(lifecycleLock)(
            Effect.gen(function* () {
              const state = yield* SubscriptionRef.get(stateRef)
              const matches = state.sessions.filter(
                session =>
                  session.threadId === input.threadId &&
                  (input.deviceId === undefined || session.deviceId === input.deviceId || session.openedAs === input.deviceId),
              )
              if (matches.length === 0) {
                return yield* Effect.fail(
                  new DeviceOperationFailed({
                    message: 'Device session lookup failed: no matching session in this thread, so no shutdown was attempted.',
                  }),
                )
              }
              const deviceKeys = new Set(matches.map(session => `${session.platform}:${session.deviceId}`))
              const ending = state.sessions.filter(session => deviceKeys.has(`${session.platform}:${session.deviceId}`))
              const targets = [...deviceKeys].flatMap(key => {
                const match = state.devices.find(device => `${device.platform}:${device.id}` === key)
                return match === undefined ? [] : [match]
              })
              if (targets.length === 0) {
                return yield* Effect.fail(new DeviceNotFound({ message: `Device ${input.deviceId ?? matches[0]?.deviceId ?? ''} was not found.` }))
              }

              return { ending, targets }
            }),
          ),
        )
        const results = yield* Effect.all(
          plan.targets.map(target =>
            Effect.result(
              Effect.gen(function* () {
                yield* Effect.uninterruptible(agentCommands.endForDevice(target.id).pipe(Effect.ignore))
                const lockId = target.platform === 'android' && !target.physical ? target.name : target.id
                const lock = yield* deviceLock(target.platform, lockId)
                yield* restore(Semaphore.withPermit(lock)(platformFor(target.platform).shutDown(target.id)))
                yield* Semaphore.withPermit(lifecycleLock)(
                  Effect.gen(function* () {
                    const settingsNow = yield* Ref.get(settingsRef)
                    if (!settingsNow.useDevices) {
                      return
                    }
                    if ((yield* Ref.get(generationRef)) !== generation) {
                      return
                    }
                    yield* endViewersForDevice(target.id, 'device-closed')
                    yield* publish(previous => ({
                      ...previous,
                      devices: previous.devices.map(device =>
                        device.platform === target.platform && device.id === target.id ? { ...device, booted: false } : device,
                      ),
                      sessions: previous.sessions.filter(session => !(session.platform === target.platform && session.deviceId === target.id)),
                    }))
                  }),
                )
              }),
            ),
          ),
          { concurrency: 'unbounded' },
        )
        for (const result of results) {
          if (result._tag === 'Failure') {
            return yield* Effect.fail(result.failure)
          }
        }

        return { closedSessions: plan.ending.length, poweredOff: true }
      }),
    )

  const shutDown = (input: {
    readonly deviceId: DeviceId
    readonly platform: DevicePlatform
  }): Effect.Effect<{ readonly poweredOff: true }, DeviceCockpitOperationError> =>
    Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        const settings = yield* Ref.get(settingsRef)
        if (!settings.useDevices) {
          return yield* Effect.fail(devicesOffError())
        }
        let listed = yield* SubscriptionRef.get(stateRef)
        let device = findListedDevice(listed.devices, input.platform, input.deviceId)
        if (listed.service.state !== 'ready' || device === undefined) {
          listed = yield* restore(refresh)
          device = findListedDevice(listed.devices, input.platform, input.deviceId)
        }
        if (device === undefined) {
          return yield* Effect.fail(new DeviceNotFound({ message: `Device ${input.deviceId} was not found.` }))
        }
        const prepared = yield* Semaphore.withPermit(lifecycleLock)(
          Effect.gen(function* () {
            const settingsNow = yield* Ref.get(settingsRef)
            if (!settingsNow.useDevices) {
              return yield* Effect.fail(devicesOffError())
            }
            const generation = yield* Ref.get(generationRef)
            const latest = yield* SubscriptionRef.get(stateRef)
            const current = findListedDevice(latest.devices, input.platform, input.deviceId) ?? device
            if (current === undefined) {
              return yield* Effect.fail(new DeviceNotFound({ message: `Device ${input.deviceId} was not found.` }))
            }
            const sessionsOnDevice = latest.sessions.filter(session => session.platform === current.platform && session.deviceId === current.id)
            yield* endViewersForDevice(current.id, 'device-closed')
            if (sessionsOnDevice.length > 0) {
              yield* publish(previous => ({
                ...previous,
                sessions: previous.sessions.filter(session => !(session.platform === current.platform && session.deviceId === current.id)),
              }))
            }

            return { current, generation }
          }),
        )
        yield* agentCommands.endForDevice(prepared.current.id, noDeviceSessionInState(prepared.current.id)).pipe(Effect.ignore)
        if (!prepared.current.booted) {
          return { poweredOff: true as const }
        }
        const lockId = prepared.current.platform === 'android' && !prepared.current.physical ? prepared.current.name : prepared.current.id
        const lock = yield* deviceLock(prepared.current.platform, lockId)
        yield* restore(
          Semaphore.withPermit(lock)(
            Effect.gen(function* () {
              yield* platformFor(prepared.current.platform).shutDown(prepared.current.id)
              yield* Semaphore.withPermit(lifecycleLock)(
                Effect.gen(function* () {
                  const settingsNow = yield* Ref.get(settingsRef)
                  if (!settingsNow.useDevices) {
                    return
                  }
                  if ((yield* Ref.get(generationRef)) !== prepared.generation) {
                    return
                  }
                  yield* publish(previous => ({
                    ...previous,
                    devices: previous.devices.map(candidate =>
                      candidate.platform === prepared.current.platform && candidate.id === prepared.current.id ? { ...candidate, booted: false } : candidate,
                    ),
                  }))
                }),
              )
            }),
          ),
        )

        return { poweredOff: true as const }
      }),
    )

  const requireOpen = (input: {
    readonly threadId: string
    readonly deviceId: DeviceId
  }): Effect.Effect<{ session: DeviceSession; device: Device }, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const state = yield* SubscriptionRef.get(stateRef)
      const session = state.sessions.find(
        candidate => candidate.threadId === input.threadId && (candidate.deviceId === input.deviceId || candidate.openedAs === input.deviceId),
      )
      if (session === undefined) {
        return yield* Effect.fail(new DeviceNotOpen({ message: notOpenMessage(input.deviceId) }))
      }
      const device = state.devices.find(candidate => candidate.platform === session.platform && candidate.id === session.deviceId)
      if (device === undefined) {
        return yield* Effect.fail(new DeviceNotFound({ message: `Device ${session.deviceId} was not found.` }))
      }

      return { session, device }
    })

  const detail = (input: { readonly threadId: string; readonly deviceId: DeviceId }): Effect.Effect<DeviceDetail, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const { session } = yield* requireOpen(input)
      return yield* platformFor(session.platform).detail(session.deviceId)
    })

  const action = (input: {
    readonly threadId: string
    readonly deviceId: DeviceId
    readonly action: DeviceAction
  }): Effect.Effect<DeviceDetail, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const { session } = yield* requireOpen(input)
      if (!actionSupportedOn(session.platform, input.action)) {
        return yield* Effect.fail(
          new DeviceActionUnavailable({
            message: `Device action ${input.action._tag} is not supported on ${platformLabel(session.platform)}.`,
          }),
        )
      }
      return yield* platformFor(session.platform).action(session.deviceId, input.action)
    })

  const screenshot = (input: { readonly threadId: string; readonly deviceId: DeviceId }): Effect.Effect<Uint8Array, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const { session } = yield* requireOpen(input)
      return yield* platformFor(session.platform).screenshot(session.deviceId)
    })

  const accessibility = (input: {
    readonly threadId: string
    readonly deviceId: DeviceId
  }): Effect.Effect<AccessibilitySnapshot, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const { session } = yield* requireOpen(input)
      return yield* platformFor(session.platform).accessibility(session.deviceId)
    })

  const eventLog = (input: { readonly threadId: string; readonly deviceId: DeviceId }): Stream.Stream<DeviceEventLog, DeviceCockpitOperationError> =>
    Stream.unwrap(
      Effect.map(requireOpen(input), ({ session }) =>
        platformFor(session.platform)
          .eventLog(session.deviceId)
          .pipe(
            Stream.mapAccum(
              () => NO_EVENT_LOG_ENTRIES,
              (entries, entry) => {
                const next = [...entries, entry].slice(-DEVICE_EVENT_LOG_LIMIT)
                return [next, [{ entries: next }]] as const
              },
            ),
          ),
      ),
    )

  const foregroundApp = (input: { readonly threadId: string; readonly deviceId: DeviceId }): Stream.Stream<DeviceForegroundApp, DeviceCockpitOperationError> =>
    Stream.unwrap(Effect.map(requireOpen(input), ({ session }) => platformFor(session.platform).foregroundApp(session.deviceId)))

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
      const now = yield* Clock.currentTimeMillis
      yield* expireUnusedViewers(now)
      const state = yield* SubscriptionRef.get(stateRef)
      const session = state.sessions.find(
        candidate => candidate.threadId === input.threadId && (candidate.deviceId === input.deviceId || candidate.openedAs === input.deviceId),
      )
      if (session === undefined) {
        return yield* Effect.fail(new DeviceNotOpen({ message: notOpenMessage(input.deviceId) }))
      }
      const suffix = globalThis.crypto.randomUUID().replaceAll('-', '')
      const ticket = `live_${suffix}`
      const viewerId = `viewer_${suffix.slice(0, 12)}${Math.trunc(now).toString(36)}`
      const endSignal = yield* Deferred.make<ViewerEndReason>()
      const record: ViewerRecord = {
        ticket,
        viewerId,
        threadId: session.threadId,
        deviceId: session.deviceId,
        platform: session.platform,
        media: input.media,
        expiresAt: now + LIVE_TICKET_TTL_MS,
        inputState: emptyLiveViewerInputState,
        claimed: false,
        connected: false,
        endSignal,
      }
      yield* Ref.update(viewersRef, viewers => new Map(viewers).set(viewerId, record))

      return {
        ticket,
        viewerId,
        expiresAt: record.expiresAt,
        maxStreamMs: options.maxStreamMs ?? LIVE_STREAM_MAX_MS,
        media: input.media,
      }
    })

  const maxStreamMs = options.maxStreamMs ?? LIVE_STREAM_MAX_MS

  const liveVideo = (ticket: string): Stream.Stream<Uint8Array, DeviceCockpitOperationError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const settings = yield* Ref.get(settingsRef)
        if (!settings.useDevices) {
          return yield* Effect.fail(devicesOffError())
        }
        const now = yield* Clock.currentTimeMillis
        yield* expireUnusedViewers(now)
        const viewers = yield* Ref.get(viewersRef)
        const record = [...viewers.values()].find(viewer => viewer.ticket === ticket)
        if (record === undefined) {
          const tombstone = (yield* Ref.get(ticketTombstonesRef)).get(ticket)
          if (tombstone !== undefined) {
            return yield* Effect.fail(
              new LiveTicketRefused({
                reason: tombstone.reason,
                message: tombstone.reason === 'expired' ? 'This live video ticket has expired. Ask for a new one.' : 'This live video ticket has ended.',
              }),
            )
          }
          return yield* Effect.fail(new LiveTicketRefused({ reason: 'unknown', message: 'This live video ticket is not valid.' }))
        }
        if (record.claimed) {
          return yield* Effect.fail(new LiveTicketRefused({ reason: 'used', message: 'This live video ticket has already opened a stream.' }))
        }
        if (now >= record.expiresAt) {
          yield* expireViewer(record.viewerId)
          return yield* Effect.fail(new LiveTicketRefused({ reason: 'expired', message: 'This live video ticket has expired. Ask for a new one.' }))
        }
        const state = yield* SubscriptionRef.get(stateRef)
        if (!state.sessions.some(session => session.threadId === record.threadId && session.deviceId === record.deviceId)) {
          return yield* Effect.fail(new LiveTicketRefused({ reason: 'not-open', message: 'The device is no longer open in this thread.' }))
        }
        type ClaimOutcome = { readonly _tag: 'refused'; readonly reason: 'ended' | 'used' } | { readonly _tag: 'ok'; readonly record: ViewerRecord }
        const claim = yield* Ref.modify<ReadonlyMap<string, ViewerRecord>, ClaimOutcome>(viewersRef, current => {
          const latest = current.get(record.viewerId)
          if (latest === undefined) {
            return [{ _tag: 'refused', reason: 'ended' }, current]
          }
          if (latest.claimed) {
            return [{ _tag: 'refused', reason: 'used' }, current]
          }
          const claimedRecord: ViewerRecord = { ...latest, claimed: true, connected: true }
          return [{ _tag: 'ok', record: claimedRecord }, new Map(current).set(latest.viewerId, claimedRecord)]
        })
        if (claim._tag === 'refused') {
          return yield* Effect.fail(
            new LiveTicketRefused(
              claim.reason === 'used'
                ? { reason: 'used', message: 'This live video ticket has already opened a stream.' }
                : { reason: 'ended', message: 'This live video ticket has ended.' },
            ),
          )
        }

        const claimed = claim.record
        return Stream.callback<Uint8Array>(queue =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() => endViewer(claimed.viewerId, 'viewer-left').pipe(Effect.ignore))
            const fiber = yield* Effect.forkScoped(
              Effect.gen(function* () {
                const streamStartedAt = yield* Clock.currentTimeMillis
                const baseMicros = Math.trunc(streamStartedAt * 1000)
                let frameCounter = 0
                const platform = platformFor(claimed.platform)
                const frames = platform.liveFrames({
                  deviceId: claimed.deviceId,
                  media: claimed.media,
                  viewerId: claimed.viewerId,
                })
                type ConsumeOutcome = { readonly _tag: 'ended' } | { readonly _tag: 'failed' }
                const consume: Effect.Effect<ConsumeOutcome> = frames.pipe(
                  Stream.runForEach(frame =>
                    Effect.gen(function* () {
                      frameCounter += 1
                      yield* Queue.offer(queue, encodeLiveFrame(frame))
                    }),
                  ),
                  Effect.as({ _tag: 'ended' as const }),
                  Effect.catchCause(cause =>
                    Effect.gen(function* () {
                      yield* Effect.logWarning('live device stream failed', cause)

                      return { _tag: 'failed' as const }
                    }),
                  ),
                )
                const waitStop: Effect.Effect<{ readonly _tag: 'stop'; readonly reason: ViewerEndReason }> = Effect.race(
                  Deferred.await(claimed.endSignal).pipe(Effect.map(reason => ({ _tag: 'stop' as const, reason }))),
                  Effect.sleep(Duration.millis(maxStreamMs)).pipe(Effect.map(() => ({ _tag: 'stop' as const, reason: 'max-lifetime' as const }))),
                )
                const outcome = yield* Effect.race(consume, waitStop)
                let reason: ViewerEndReason
                if (outcome._tag === 'stop') {
                  reason = outcome.reason
                  yield* endViewer(claimed.viewerId, reason).pipe(Effect.ignore)
                } else {
                  const latestState = yield* SubscriptionRef.get(stateRef)
                  const sessionOpen = latestState.sessions.some(session => session.threadId === claimed.threadId && session.deviceId === claimed.deviceId)
                  reason = outcome._tag === 'failed' || sessionOpen ? 'stream-failed' : 'device-closed'
                  yield* endViewer(claimed.viewerId, reason).pipe(Effect.ignore)
                }
                const nowMicros = (yield* Clock.currentTimeMillis) * 1000
                const timestamp = Math.max(baseMicros + frameCounter * 33_333, Math.trunc(nowMicros))
                yield* Queue.offer(queue, encodeLiveFrame({ _tag: 'end', flags: 0, timestamp, reason }))
                yield* Queue.end(queue)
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
      yield* expireUnusedViewers(now)
      const state = yield* SubscriptionRef.get(stateRef)
      const openSessions = new Set(state.sessions.map(session => `${session.threadId}|${session.deviceId}`))
      type InputOutcome =
        | { readonly _tag: 'failed'; readonly error: LiveInputRefused }
        | { readonly _tag: 'accepted'; readonly record: ViewerRecord; readonly events: ReadonlyArray<LiveInputEvent> }
      const outcome = yield* Ref.modify<ReadonlyMap<string, ViewerRecord>, InputOutcome>(viewersRef, viewers => {
        const record = viewers.get(input.viewerId)
        if (record === undefined) {
          return [
            {
              _tag: 'failed',
              error: new LiveInputRefused({ reason: 'unknown-viewer', message: 'No live viewer matches this viewerId.' }),
            },
            viewers,
          ]
        }
        if (!openSessions.has(`${record.threadId}|${record.deviceId}`)) {
          return [
            {
              _tag: 'failed',
              error: new LiveInputRefused({ reason: 'session-gone', message: 'The device session for this viewer is gone.' }),
            },
            viewers,
          ]
        }
        if (!record.connected && now >= record.expiresAt) {
          return [
            {
              _tag: 'failed',
              error: new LiveInputRefused({ reason: 'expired', message: 'This live viewer ticket has expired.' }),
            },
            viewers,
          ]
        }
        if (viewerBatchIsStale(record.inputState, input.batchSeq)) {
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
        const nextViewers = new Map(viewers)
        let targetState = record.inputState
        const deviceEvents: Array<LiveInputEvent> = []
        const others = () =>
          [...nextViewers.values()].filter(
            candidate =>
              candidate.viewerId !== input.viewerId &&
              candidate.threadId === record.threadId &&
              candidate.deviceId === record.deviceId &&
              candidate.platform === record.platform,
          )
        for (const event of input.events) {
          if (event._tag === 'pointer' && event.action === 'begin') {
            let takeover = false
            for (const other of others()) {
              if (other.inputState.activePointer !== null) {
                takeover = true
                nextViewers.set(other.viewerId, {
                  ...other,
                  inputState: { ...other.inputState, activePointer: null },
                })
              }
            }
            targetState = applyLiveInputEvents(targetState, input.batchSeq, [event])
            deviceEvents.push(takeover ? { _tag: 'pointer', action: 'move', x: event.x, y: event.y } : event)
          } else if (event._tag === 'key' && event.action === 'down') {
            let taken = false
            for (const other of others()) {
              if (other.inputState.pressedKeys.some(press => press.code === event.code)) {
                taken = true
                nextViewers.set(other.viewerId, {
                  ...other,
                  inputState: {
                    ...other.inputState,
                    pressedKeys: other.inputState.pressedKeys.filter(press => press.code !== event.code),
                  },
                })
              }
            }
            const targetHeld = targetState.pressedKeys.some(press => press.code === event.code)
            targetState = applyLiveInputEvents(targetState, input.batchSeq, [event])
            if (!taken || targetHeld) {
              deviceEvents.push(event)
            }
          } else {
            // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot of the state before applyLiveInputEvents replaces targetState
            const beforeEvent = targetState
            targetState = applyLiveInputEvents(targetState, input.batchSeq, [event])
            if (event._tag === 'pointer' && event.action !== 'begin') {
              if (beforeEvent.activePointer !== null) {
                deviceEvents.push(event)
              }
            } else if (event._tag === 'key' && event.action === 'up') {
              if (beforeEvent.pressedKeys.some(press => press.code === event.code)) {
                deviceEvents.push(event)
              }
            } else {
              deviceEvents.push(event)
            }
          }
        }
        const nextRecord: ViewerRecord = { ...record, inputState: targetState }
        nextViewers.set(input.viewerId, nextRecord)
        return [{ _tag: 'accepted', record: nextRecord, events: deviceEvents }, nextViewers]
      })
      if (outcome._tag === 'failed') {
        if (outcome.error.reason === 'unknown-viewer') {
          const tombstone = (yield* Ref.get(viewerTombstonesRef)).get(input.viewerId)
          if (tombstone !== undefined) {
            return yield* Effect.fail(
              new LiveInputRefused({
                reason: tombstone.kind === 'expired' ? 'expired' : 'viewer-ended',
                message: tombstone.kind === 'expired' ? 'This live viewer ticket has expired.' : 'This live viewer has ended.',
              }),
            )
          }
        }
        return yield* Effect.fail(outcome.error)
      }
      if (outcome.events.length > 0) {
        yield* platformFor(outcome.record.platform).input(outcome.record.deviceId, outcome.events)
      }

      return { batchSeq: input.batchSeq }
    })

  const saveSettings = (patch: DeviceCockpitSettingsPatch): Effect.Effect<DeviceCockpitSettings, DeviceCockpitOperationError> =>
    Semaphore.withPermit(settingsLock)(
      Effect.gen(function* () {
        const saved = yield* Semaphore.withPermit(lifecycleLock)(
          Effect.gen(function* () {
            const stored = yield* settingsStore.save(patch)
            const { previous, settings: next } = stored
            yield* Ref.set(settingsRef, next)
            const turningOff = previous.useDevices && !next.useDevices
            if (turningOff) {
              yield* Ref.update(generationRef, value => value + 1)
              yield* publish(state => ({
                ...state,
                service: { state: 'disabled', detail: null },
                platforms: offPlatforms,
                devices: [],
                starting: [],
                sessions: [],
              }))
            } else if (!previous.useDevices && next.useDevices) {
              yield* publish(state => ({
                ...state,
                service: { state: 'idle', detail: null },
              }))
            } else {
              yield* publish(state => state)
            }

            const agentRevoked = (previous.agentAccess && !next.agentAccess) || hasRevokedProjectChoice(previous, next)
            return { next, turningOff, agentRevoked }
          }),
        )
        if (saved.turningOff) {
          yield* endAllViewers('devices-off')
          yield* agentCommands.endAll.pipe(Effect.ignore)
          yield* hub.stop.pipe(Effect.ignore)
        } else if (saved.agentRevoked) {
          yield* agentCommands.endAll.pipe(Effect.ignore)
        }

        return saved.next
      }),
    )

  const seenToolsRef = yield* Ref.make(toolProgressKey(initialTools))
  const toolsWatcher = tools.changes.pipe(
    Stream.runForEach(progress =>
      Effect.gen(function* () {
        const changed = yield* Ref.modify(seenToolsRef, previous => [previous !== toolProgressKey(progress), toolProgressKey(progress)])
        if (changed) {
          yield* publish(state => ({ ...state, tools: progress }))
        }
        const helperProgress: DeviceToolProgress = progress.androidPhoneHelper
        if (helperProgress._tag !== 'failed') {
          yield* Ref.set(wrongChecksumHandledRef, false)
        }
        if (helperProgress._tag === 'failed' && helperProgress.code === 'wrong-checksum') {
          const handled = yield* Ref.modify(wrongChecksumHandledRef, previous => [previous, true])
          if (!handled) {
            yield* fatalStop.pipe(Effect.ignore)
          }
        }
      }),
    ),
    Effect.catchCause(cause =>
      Effect.gen(function* () {
        yield* Effect.logWarning('device tools progress watcher stopped', cause)
      }),
    ),
  )
  yield* Effect.forkIn(toolsWatcher, watchScope)

  const hubWatcher = hub.statusChanges.pipe(
    Stream.runForEach(status =>
      Effect.gen(function* () {
        const settings = yield* Ref.get(settingsRef)
        if (!settings.useDevices) {
          return
        }
        if (status.state === 'starting' || status.state === 'installing' || status.state === 'failed') {
          yield* publish(state => (state.service.state === 'ready' && status.state === 'installing' ? state : { ...state, service: status }))
          return
        }
        if (status.state === 'disabled') {
          const current = yield* SubscriptionRef.get(stateRef)
          if (current.service.state === 'ready' || current.service.state === 'starting') {
            yield* publish(state => ({ ...state, service: { state: 'idle', detail: null } }))
          }
          return
        }
        if (status.state === 'ready') {
          const current = yield* SubscriptionRef.get(stateRef)
          if (current.service.state === 'starting') {
            yield* refresh.pipe(Effect.ignore)
          }
        }
      }),
    ),
    Effect.catchCause(cause =>
      Effect.gen(function* () {
        yield* Effect.logWarning('device hub status watcher stopped', cause)
      }),
    ),
  )
  yield* Effect.forkIn(hubWatcher, watchScope)

  const stop: Effect.Effect<void> = Effect.gen(function* () {
    yield* Scope.close(watchScope, Exit.void).pipe(Effect.ignore)
    yield* endAllViewers('devices-off')
    yield* agentCommands.endAll.pipe(Effect.ignore)
    yield* hub.stop.pipe(Effect.ignore)
  })

  const status: Effect.Effect<{ readonly state: 'off' | 'idle' | 'installing' | 'starting' | 'ready' | 'failed' }> = Effect.map(
    SubscriptionRef.get(stateRef),
    state => ({
      state: state.service.state === 'disabled' ? 'off' : state.service.state,
    }),
  )

  return {
    status,
    state: SubscriptionRef.get(stateRef),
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
    stop,
  }
})
