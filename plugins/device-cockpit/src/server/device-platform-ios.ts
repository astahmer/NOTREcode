import { Host } from '@notrecode/host'
import { ChildProcessSpawner } from 'effect/process'
import { Clock, Deferred, Duration, Effect, Fiber, Layer, Match, Option, Path, Queue, Ref, Semaphore, Stream, SubscriptionRef, SynchronizedRef } from 'effect'
import type { Cause } from 'effect'
import type { DeviceAction } from '../domain/device-actions.ts'
import { actionSupportedOn } from '../domain/device-actions.ts'
import type { PlatformListResult } from '../domain/device-agent.ts'
import { emptyDeviceFoldState } from '../domain/device-detail.ts'
import type { DeviceDetail } from '../domain/device-detail.ts'
import { DeviceActionUnavailable, DeviceBootFailed, DeviceOperationFailed } from '../domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import type { AccessibilitySnapshot, DeviceEventLogEntry, DeviceForegroundApp } from '../domain/device-info.ts'
import type { LiveInputEvent } from '../domain/device-input.ts'
import { LIVE_FRAME_MAX_BYTES } from '../domain/device-live.ts'
import type { LiveFrame, LiveMedia, LiveScreenInfo } from '../domain/device-live.ts'
import type { PlatformSupport } from '../domain/device-state.ts'
import { asDeviceId } from '../domain/device-values.ts'
import type { Device, DeviceId, DeviceOrientation } from '../domain/device-values.ts'
import { DeviceHub } from './device-hub.ts'
import type { DeviceHubShape, HubRequest, HubResponse, HubSocket, HubStreamResponse } from './device-hub.ts'
import { DeviceTools } from './device-tools.ts'
import { DevicePlatformIos } from './device-platform.ts'
import type { DevicePlatformShape, PlatformLiveRequest, PlatformStartInput } from './device-platform.ts'
import { hubErrorText } from './hub-error.ts'
import { commandEnvironmentOf, environmentOf, makeSpawnCommandRunner } from './ios-command-runner.ts'
import type { CommandRunner, XcrunEnvironment } from './ios-command-runner.ts'
import { initialIosInputState, iosKeyboardLayoutFromDefaults, parseIosDefaultsStringList, translateIosInputEvents } from './ios-input.ts'
import type { IosButtonUnavailable, IosKeyboardLayout } from './ios-input.ts'
import { decodeJsonBytes as decodeJson, isJsonObject, jsonArrayOf, parseJsonLine } from './json.ts'
import type { Json, JsonObject } from './json.ts'
import { parsePng } from './png.ts'
import {
  accessibilityErrorOf,
  contentSizeTextSize,
  eventLogBatchFromSse,
  foregroundAppFromAppState,
  initialSseState,
  parseAccessibilitySnapshot,
  parseAvccChunk,
  parseBooleanToggle,
  parseIosConfig,
  parseIosConfigBytes,
  parseMjpegChunk,
  parseSseText,
  parseTaggedMessage,
  screenInfoFromConfig,
  taggedMessage,
} from './ios-protocol.ts'
import type { IosConfigSnapshot } from './ios-protocol.ts'

const LIST_TIMEOUT_MS = 40_000
const BOOT_TIMEOUT_MS = 130_000
const GRID_START_TIMEOUT_MS = 180_000
const SHUTDOWN_TIMEOUT_MS = 45_000
const SCREENSHOT_TIMEOUT_MS = 60_000
const ACCESSIBILITY_TIMEOUT_MS = 15_000
const HUB_CALL_TIMEOUT_MS = 15_000
const COMMAND_TIMEOUT_MS = 30_000
const DETAIL_COMMAND_TIMEOUT_MS = 15_000
const LINK_ADMITTED_TIMEOUT_MS = 5000
const HINGE_TIMEOUT_MS = 10_000
const LAYOUT_READ_TIMEOUT_MS = 5000
const VIEWER_MAX_QUEUED_FRAMES = 8
const END_REASON_DEVICE_CLOSED = 'device-closed'
const END_REASON_STREAM_FAILED = 'stream-failed'
const CONFIG_PATH = (deviceId: DeviceId): string => `/vendor/serve-sim/helper/${encodeURIComponent(deviceId)}/config`
const AX_PATH = (deviceId: DeviceId): string => `/vendor/serve-sim/helper/${encodeURIComponent(deviceId)}/ax`
const STREAM_PATH = (deviceId: DeviceId, media: LiveMedia): string =>
  `/vendor/serve-sim/helper/${encodeURIComponent(deviceId)}/${media === 'h264' ? 'stream.avcc' : 'stream.mjpeg'}`
const WS_PATH = (deviceId: DeviceId): string => `/vendor/serve-sim/helper/ws?device=${encodeURIComponent(deviceId)}`
const EVENT_LOG_PATH = (deviceId: DeviceId): string => `/vendor/serve-sim/api/event-log/events?device=${encodeURIComponent(deviceId)}&limit=100`
const APP_STATE_PATH = (deviceId: DeviceId): string => `/vendor/serve-sim/appstate?device=${encodeURIComponent(deviceId)}`
const SCREENSHOT_PATH = (deviceId: DeviceId): string => `/vendor/serve-sim/api/screenshot?device=${encodeURIComponent(deviceId)}&format=png`

const nowMicros: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, millis => Math.max(0, Math.trunc(millis * 1000)))

const failure = (message: string): DeviceOperationFailed => new DeviceOperationFailed({ message })

const opFailed = (message: string): Effect.Effect<never, DeviceCockpitOperationError> => Effect.fail(failure(message))

export interface IosPlatformOptions extends XcrunEnvironment {
  readonly hubEntryPath?: () => Effect.Effect<string | null, DeviceCockpitOperationError>
  readonly nodePath?: string
}

interface RuntimeConfig {
  readonly width: number
  readonly height: number
  readonly observedOrientation: DeviceOrientation
  readonly inputUnavailable: boolean
  readonly initialized: boolean
}

const initialRuntimeConfig: RuntimeConfig = {
  width: 0,
  height: 0,
  observedOrientation: 'portrait',
  inputUnavailable: false,
  initialized: false,
}

interface ViewerRecord {
  readonly queue: Queue.Queue<LiveFrame, DeviceCockpitOperationError | Cause.Done>
}

interface IosLink {
  readonly socket: HubSocket
  readonly admitted: Deferred.Deferred<void, DeviceCockpitOperationError>
  readonly closed: Deferred.Deferred<void>
}

interface DeviceRuntime {
  readonly config: SubscriptionRef.SubscriptionRef<RuntimeConfig>
  readonly inputState: Ref.Ref<ReturnType<typeof initialIosInputState>>
  readonly layout: Ref.Ref<IosKeyboardLayout>
  readonly layoutKnown: Ref.Ref<boolean>
  readonly layoutGeneration: Ref.Ref<number>
  readonly layoutRead: Ref.Ref<Fiber.Fiber<void, never> | null>
  readonly viewers: Ref.Ref<ReadonlyArray<ViewerRecord>>
  readonly link: Ref.Ref<IosLink | null>
  readonly linkSupervisor: Ref.Ref<Fiber.Fiber<void, never> | null>
  readonly linkLock: Semaphore.Semaphore
  readonly supervisorLock: Semaphore.Semaphore
  readonly inputLock: Semaphore.Semaphore
}

const applyConfigSnapshot = (previous: RuntimeConfig, snapshot: IosConfigSnapshot): RuntimeConfig => {
  const width = snapshot.width > 0 ? snapshot.width : previous.width
  const height = snapshot.height > 0 ? snapshot.height : previous.height
  const observedOrientation = snapshot.observedOrientation ?? previous.observedOrientation
  const inputUnavailable = snapshot.inputUnavailable
  if (
    width === previous.width &&
    height === previous.height &&
    observedOrientation === previous.observedOrientation &&
    inputUnavailable === previous.inputUnavailable &&
    previous.initialized
  ) {
    return previous
  }
  return { width, height, observedOrientation, inputUnavailable, initialized: true }
}

const timeoutError = (timeoutMs: number, message?: string): DeviceOperationFailed =>
  failure(message ?? `The device hub did not answer within ${Math.round(timeoutMs / 1000)} seconds.`)

const callHub = Effect.fn('hub call')(function* (
  hub: DeviceHubShape,
  request: HubRequest,
  timeoutMs: number,
  timeoutMessage?: string,
): Effect.fn.Return<HubResponse, DeviceCockpitOperationError> {
  const result = yield* Effect.timeoutOption(hub.call(request), Duration.millis(timeoutMs))
  if (Option.isNone(result)) {
    return yield* Effect.fail(timeoutError(timeoutMs, timeoutMessage))
  }

  return result.value
})

const callHubJson = Effect.fn('hub json call')(function* (
  hub: DeviceHubShape,
  request: HubRequest,
  timeoutMs: number,
  timeoutMessage?: string,
): Effect.fn.Return<Json | null, DeviceCockpitOperationError> {
  const response = yield* callHub(hub, request, timeoutMs, timeoutMessage)
  if (response.status < 200 || response.status >= 300) {
    return yield* opFailed(`The device hub answered HTTP ${response.status} for ${request.path}.`)
  }

  return decodeJson(response.body)
})

const runtimeVersionFromKey = (key: string): string => {
  const match = /SimRuntime\.iOS-([0-9]+)-([0-9]+)/iu.exec(key)
  if (match !== null) {
    return `iOS ${match[1] ?? '0'}.${match[2] ?? '0'}`
  }
  const tail = key.split('.').pop() ?? ''
  return tail.replaceAll('-', '.') || 'iOS'
}

const mapHubSimulators = (body: Json | null, into: Map<string, Device>): void => {
  if (!isJsonObject(body)) {
    return
  }
  for (const raw of jsonArrayOf(body['simulators']) ?? []) {
    if (!isJsonObject(raw)) {
      continue
    }
    const rawId = raw['id']
    const rawName = raw['name']
    const rawVersion = raw['version']
    if (typeof rawId !== 'string' || rawId === '' || into.has(rawId)) {
      continue
    }
    const name = typeof rawName === 'string' && rawName !== '' ? rawName : 'iOS Simulator'
    const version = typeof rawVersion === 'string' && rawVersion !== '' ? rawVersion : 'iOS'
    into.set(rawId, {
      id: asDeviceId(rawId),
      platform: 'ios',
      name,
      version,
      booted: raw['booted'] === true,
      physical: raw['physical'] === true,
    })
  }
}

const mapSimctlSimulators = (body: Json | null, into: Map<string, Device>): void => {
  if (!isJsonObject(body)) {
    return
  }
  const devices = body['devices']
  if (!isJsonObject(devices)) {
    return
  }
  for (const [runtimeKey, entries] of Object.entries(devices)) {
    if (!/SimRuntime\.iOS-/iu.test(runtimeKey)) {
      continue
    }
    for (const raw of jsonArrayOf(entries) ?? []) {
      if (!isJsonObject(raw) || raw['isAvailable'] === false) {
        continue
      }
      const rawId = raw['udid']
      const rawName = raw['name']
      if (typeof rawId !== 'string' || rawId === '' || into.has(rawId)) {
        continue
      }
      into.set(rawId, {
        id: asDeviceId(rawId),
        platform: 'ios',
        name: typeof rawName === 'string' && rawName !== '' ? rawName : 'iOS Simulator',
        version: runtimeVersionFromKey(runtimeKey),
        booted: raw['state'] === 'Booted',
        physical: false,
      })
    }
  }
}

const iosActionForbidden = (action: DeviceAction): Effect.Effect<never, DeviceCockpitOperationError> =>
  Effect.fail(new DeviceActionUnavailable({ message: `Device ${action._tag} is not supported on iOS.` }))

const helperMissing = (operation: string): Effect.Effect<never, DeviceCockpitOperationError> =>
  Effect.fail(
    new DeviceActionUnavailable({
      message: `Device ${operation} requires a helper missing from this install. Set up device support again.`,
    }),
  )

const buttonUnavailableMessage = (button: IosButtonUnavailable): string => {
  if (button === 'recents') {
    return 'Recents is unavailable on this iOS Simulator.'
  }
  if (button === 'power') {
    return 'Lock is unavailable on this iOS Simulator.'
  }
  return 'Back is unavailable on iOS.'
}

const permissionService = (permission: Extract<DeviceAction, { _tag: 'setPermission' }>['permission']): string | null => {
  switch (permission) {
    case 'camera':
      return null
    case 'microphone':
      return 'microphone'
    case 'photos':
      return 'photos'
    case 'contacts':
      return 'contacts'
    case 'calendar':
      return 'calendar'
    case 'reminders':
      return 'reminders'
    case 'location':
      return 'location'
    case 'motion':
      return 'motion'
    case 'media-library':
      return 'media-library'
    case 'faceid':
      return null
    case 'notifications':
      return null
  }
}

const textSizeCategory = (textSize: Extract<DeviceAction, { _tag: 'setTextSize' }>['value']): string => {
  switch (textSize) {
    case 'small':
      return 'small'
    case 'default':
      return 'large'
    case 'large':
      return 'extra-extra-large'
    case 'extra-large':
      return 'accessibility-large'
  }
}

const toggleHelperKey = (setting: Extract<DeviceAction, { _tag: 'setToggle' }>['setting']): string | null => {
  switch (setting) {
    case 'reduceMotion':
      return 'reduce-motion'
    case 'reduceTransparency':
      return 'reduce-transparency'
    case 'showBorders':
      return 'show-borders'
    case 'voiceOver':
      return 'voiceover'
    case 'increaseContrast':
    case 'networkEnabled':
      return null
  }
}

const pushPayloadJson = (payload: Extract<DeviceAction, { _tag: 'sendPush' }>['payload']): string =>
  JSON.stringify(typeof payload === 'string' ? { aps: { alert: payload } } : payload)

const parseHelperStatus = (raw: Json | null): JsonObject => {
  if (!isJsonObject(raw)) {
    return {}
  }
  return raw
}

const statusValue = (status: JsonObject, ...keys: ReadonlyArray<string>): Json | null => {
  for (const key of keys) {
    if (Object.hasOwn(status, key)) {
      return status[key] ?? null
    }
  }
  return null
}

const parseLiquidGlass = (value: Json | null | undefined): 'clear' | 'tinted' | null => (value === 'clear' || value === 'tinted' ? value : null)

const parseColorFilter = (value: Json | null | undefined): 'none' | 'grayscale' | 'red-green' | 'green-red' | 'blue-yellow' | null =>
  value === 'none' || value === 'grayscale' || value === 'red-green' || value === 'green-red' || value === 'blue-yellow' ? value : null

const hexByte = (value: number): string => value.toString(16).padStart(2, '0')

const codecOfDescription = (description: Uint8Array): string =>
  `avc1.${hexByte(description[1] ?? 0)}${hexByte(description[2] ?? 0)}${hexByte(description[3] ?? 0)}`

const base64Of = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')

const screenshotFor = Effect.fn('device screenshot read')(function* (
  hub: DeviceHubShape,
  deviceId: DeviceId,
): Effect.fn.Return<Uint8Array, DeviceCockpitOperationError> {
  const response = yield* callHub(hub, { method: 'POST', path: SCREENSHOT_PATH(deviceId) }, SCREENSHOT_TIMEOUT_MS)
  if (response.status < 200 || response.status >= 300) {
    const body = decodeJson(response.body)
    const detailText = hubErrorText(body)
    return yield* opFailed(`Could not take a screenshot of ${deviceId}.${detailText === '' ? ` HTTP ${response.status}.` : ` ${detailText}`}`)
  }
  const dimensions = parsePng(response.body)
  if (dimensions === null) {
    return yield* opFailed(`The screenshot of ${deviceId} is not a complete PNG.`)
  }

  return response.body
})

const accessibilityFor = Effect.fn('device accessibility read')(function* (
  hub: DeviceHubShape,
  deviceId: DeviceId,
): Effect.fn.Return<AccessibilitySnapshot, DeviceCockpitOperationError> {
  const response = yield* callHub(hub, { method: 'GET', path: AX_PATH(deviceId) }, ACCESSIBILITY_TIMEOUT_MS)
  if (response.status < 200 || response.status >= 300) {
    const body = decodeJson(response.body)
    const detailText = hubErrorText(body)
    return yield* opFailed(`Accessibility is unavailable for ${deviceId}.${detailText === '' ? ` HTTP ${response.status}.` : ` ${detailText}`}`)
  }
  const body = decodeJson(response.body)
  const accessibilityError = accessibilityErrorOf(body)
  if (accessibilityError !== null) {
    return yield* opFailed(`Accessibility is unavailable for ${deviceId}: ${accessibilityError}`)
  }
  const snapshot = parseAccessibilitySnapshot(body)
  if (snapshot === null) {
    return yield* opFailed(`The accessibility snapshot of ${deviceId} could not be read.`)
  }

  return snapshot
})

const sseValuesFor = (hub: DeviceHubShape, path: string): Stream.Stream<Json | null, DeviceCockpitOperationError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const response = yield* hub.openStream({ method: 'GET', path })
      if (response.status < 200 || response.status >= 300) {
        return yield* Effect.fail(failure(`The device hub answered HTTP ${response.status} for ${path}.`))
      }

      return response.chunks.pipe(
        Stream.decodeText(),
        Stream.mapAccum(
          () => initialSseState,
          (state, text) => {
            const parsed = parseSseText(state, text)
            return [parsed.state, parsed.events] as const
          },
        ),
        Stream.map(data => parseJsonLine(data)),
      )
    }),
  )

const eventLogFor = (hub: DeviceHubShape, deviceId: DeviceId): Stream.Stream<DeviceEventLogEntry, DeviceCockpitOperationError> =>
  sseValuesFor(hub, EVENT_LOG_PATH(deviceId)).pipe(
    Stream.flatMap(value => {
      const batch = eventLogBatchFromSse(value)
      if (batch === null) {
        return Stream.empty
      }
      if ('reset' in batch) {
        return Stream.fromArray(batch.reset)
      }
      return Stream.make(batch.append)
    }),
  )

const foregroundAppFor = (hub: DeviceHubShape, deviceId: DeviceId): Stream.Stream<DeviceForegroundApp, DeviceCockpitOperationError> =>
  sseValuesFor(hub, APP_STATE_PATH(deviceId)).pipe(
    Stream.map(value => foregroundAppFromAppState(value)),
    Stream.filter((app): app is DeviceForegroundApp => app !== null),
  )

const emitScreenIfChanged = Effect.fn('screen emit if changed')(function* (
  queue: Queue.Queue<LiveFrame, DeviceCockpitOperationError | Cause.Done>,
  lastScreenKey: Ref.Ref<string | null>,
  config: RuntimeConfig,
): Effect.fn.Return<void, DeviceCockpitOperationError> {
  const info: LiveScreenInfo | null = screenInfoFromConfig(
    {
      width: config.width,
      height: config.height,
      observedOrientation: config.observedOrientation,
      inputUnavailable: config.inputUnavailable,
    },
    config.observedOrientation,
  )
  if (info === null) {
    return
  }
  const key = `${info.width}x${info.height}:${info.orientation}:${String(info.inputAvailable)}:${info.inputUnavailableReason ?? ''}`
  const changed = yield* Ref.modify(lastScreenKey, previous => [previous !== key, key] as const)
  if (!changed) {
    return
  }
  const timestamp = yield* nowMicros
  yield* Queue.offer(queue, { _tag: 'screen', flags: 0, timestamp, screen: info }).pipe(Effect.ignore)
})

const offerViewerFrame = Effect.fnUntraced(function* (
  queue: Queue.Queue<LiveFrame, DeviceCockpitOperationError | Cause.Done>,
  media: LiveMedia,
  state: { ended: boolean },
  frame: LiveFrame,
): Effect.fn.Return<void, DeviceCockpitOperationError> {
  if (state.ended) {
    return
  }
  if (frame._tag === 'screen' || frame._tag === 'end') {
    if (frame._tag === 'end') {
      state.ended = true
    }
    yield* Queue.offer(queue, frame).pipe(Effect.ignore)
    return
  }
  if (frame._tag === 'decoder') {
    yield* Queue.offer(queue, frame).pipe(Effect.ignore)
    return
  }
  if (media === 'h264' && frame._tag === 'key') {
    yield* Queue.offer(queue, frame).pipe(Effect.ignore)
    return
  }
  const size = yield* Queue.size(queue)
  if (size >= VIEWER_MAX_QUEUED_FRAMES) {
    if (media === 'h264') {
      state.ended = true
      yield* Queue.offer(queue, {
        _tag: 'end',
        flags: 0,
        timestamp: frame.timestamp,
        reason: END_REASON_STREAM_FAILED,
      }).pipe(Effect.ignore)
      yield* Queue.end(queue).pipe(Effect.ignore)
    }
    return
  }
  yield* Queue.offer(queue, frame).pipe(Effect.ignore)
})

interface BuiltIosPlatform {
  readonly platform: DevicePlatformShape
  readonly stopAll: () => Effect.Effect<void>
}

const buildIosPlatform = Effect.fn('ios platform build')(function* (
  hub: DeviceHubShape,
  options: IosPlatformOptions,
): Effect.fn.Return<BuiltIosPlatform, never, ChildProcessSpawner.ChildProcessSpawner | Path.Path> {
  const host = yield* Host
  const hostEnv = yield* host.env
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const environment = environmentOf(options, { platform: host.platform, env: hostEnv })
  const runner: CommandRunner = options.runner ?? makeSpawnCommandRunner(commandEnvironmentOf(environment.env), spawner)
  const nodePath = options.nodePath ?? host.execPath
  const runtimesRef = yield* SynchronizedRef.make(new Map<string, DeviceRuntime>())
  const hingeRequestSequence = yield* Ref.make(1)
  const xcodeAvailableRef = yield* Ref.make(false)

  const hubEntry = (): Effect.Effect<string | null, DeviceCockpitOperationError> =>
    options.hubEntryPath === undefined ? Effect.succeed(null) : options.hubEntryPath()

  const helperPaths = (): Effect.Effect<{ readonly axSettings: string; readonly serveSimCli: string } | null, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const entry = yield* hubEntry()

      if (entry === null) {
        return null
      }
      const root = path.resolve(path.dirname(entry), '..', '..')
      return {
        axSettings: path.resolve(root, 'vendor', 'serve-sim', 'dist', 'simax', 'serve-sim-ax-settings'),
        serveSimCli: path.resolve(root, 'vendor', 'serve-sim', 'dist', 'serve-sim.js'),
      }
    })

  const runXcrun = (
    args: ReadonlyArray<string>,
    runOptions: { readonly stdin?: string; readonly timeoutMs?: number } = {},
  ): Effect.Effect<string, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const commandOptions: { readonly stdin?: string; readonly timeoutMs: number } =
        runOptions.stdin === undefined
          ? { timeoutMs: runOptions.timeoutMs ?? COMMAND_TIMEOUT_MS }
          : { timeoutMs: runOptions.timeoutMs ?? COMMAND_TIMEOUT_MS, stdin: runOptions.stdin }
      const result = yield* runner.run('xcrun', ['simctl', ...args], commandOptions)

      return result.stdout
    })

  const runOptionalXcrun = (args: ReadonlyArray<string>, timeoutMs: number = DETAIL_COMMAND_TIMEOUT_MS): Effect.Effect<string | null> =>
    runXcrun(args, { timeoutMs }).pipe(Effect.catch(() => Effect.succeed(null)))

  const ensureRuntime = (deviceId: DeviceId): Effect.Effect<DeviceRuntime> =>
    SynchronizedRef.modifyEffect(runtimesRef, current => {
      const existing = current.get(deviceId)
      if (existing !== undefined) {
        return Effect.succeed([existing, current] as const)
      }
      return Effect.gen(function* () {
        const config = yield* SubscriptionRef.make<RuntimeConfig>(initialRuntimeConfig)
        const inputState = yield* Ref.make(initialIosInputState())
        const layout = yield* Ref.make<IosKeyboardLayout>('positions')
        const layoutKnown = yield* Ref.make(false)
        const layoutGeneration = yield* Ref.make(0)
        const layoutRead = yield* Ref.make<Fiber.Fiber<void, never> | null>(null)
        const viewers = yield* Ref.make<ReadonlyArray<ViewerRecord>>([])
        const link = yield* Ref.make<IosLink | null>(null)
        const linkSupervisor = yield* Ref.make<Fiber.Fiber<void, never> | null>(null)
        const linkLock = yield* Semaphore.make(1)
        const supervisorLock = yield* Semaphore.make(1)
        const inputLock = yield* Semaphore.make(1)

        const runtime: DeviceRuntime = {
          config,
          inputState,
          layout,
          layoutKnown,
          layoutGeneration,
          layoutRead,
          viewers,
          link,
          linkSupervisor,
          linkLock,
          supervisorLock,
          inputLock,
        }
        const next = new Map(current)
        next.set(deviceId, runtime)
        return [runtime, next] as const
      })
    })

  const findRuntime = (deviceId: DeviceId): Effect.Effect<DeviceRuntime | null> =>
    Effect.map(SynchronizedRef.get(runtimesRef), map => map.get(deviceId) ?? null)

  const removeRuntime = (deviceId: DeviceId): Effect.Effect<void> =>
    SynchronizedRef.update(runtimesRef, current => {
      const next = new Map(current)
      next.delete(deviceId)
      return next
    })

  const updateConfig = (runtime: DeviceRuntime, snapshot: IosConfigSnapshot): Effect.Effect<void> =>
    Effect.gen(function* () {
      const previous = yield* SubscriptionRef.get(runtime.config)
      const next = applyConfigSnapshot(previous, snapshot)
      if (next !== previous) {
        yield* SubscriptionRef.set(runtime.config, next)
      }
    })

  const refreshConfigFromHub = (deviceId: DeviceId, runtime: DeviceRuntime): Effect.Effect<void, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const response = yield* callHub(hub, { method: 'GET', path: CONFIG_PATH(deviceId) }, HUB_CALL_TIMEOUT_MS)
      if (response.status < 200 || response.status >= 300) {
        return
      }
      const snapshot = parseIosConfigBytes(response.body)
      if (snapshot !== null) {
        yield* updateConfig(runtime, snapshot)
      }
    })

  type DefaultsReadOutcome = { readonly _tag: 'value'; readonly raw: string } | { readonly _tag: 'absent' } | { readonly _tag: 'error' }

  const readDefaultsOnce = (deviceId: DeviceId, key: string): Effect.Effect<DefaultsReadOutcome> =>
    runXcrun(['spawn', String(deviceId), 'defaults', 'read', '-g', key], { timeoutMs: LAYOUT_READ_TIMEOUT_MS }).pipe(
      Effect.map((raw): DefaultsReadOutcome => ({ _tag: 'value', raw })),
      Effect.catch((error: DeviceCockpitOperationError): Effect.Effect<DefaultsReadOutcome> =>
        Effect.succeed(/does not exist|could not find key/iu.test(error.message) ? { _tag: 'absent' } : { _tag: 'error' }),
      ),
    )

  const readDefaultsWithRetry = (deviceId: DeviceId, key: string): Effect.Effect<DefaultsReadOutcome> =>
    Effect.gen(function* () {
      const first = yield* readDefaultsOnce(deviceId, key)
      if (first._tag !== 'error') {
        return first
      }
      yield* Effect.sleep(Duration.millis(500))
      return yield* readDefaultsOnce(deviceId, key)
    })

  const startLayoutRead = (deviceId: DeviceId): Effect.Effect<void> =>
    Effect.gen(function* () {
      const runtime = yield* ensureRuntime(deviceId)
      const generation = yield* Ref.updateAndGet(runtime.layoutGeneration, value => value + 1)
      const previous = yield* Ref.getAndSet(runtime.layoutRead, null)
      if (previous !== null) {
        yield* Fiber.interrupt(previous).pipe(Effect.ignore)
      }
      const read = Effect.gen(function* () {
        const keyboardsOutcome = yield* readDefaultsWithRetry(deviceId, 'AppleKeyboards')
        let keyboardsRaw: string | null = null
        if (keyboardsOutcome._tag === 'error') {
          if (yield* Ref.get(runtime.layoutKnown)) {
            return
          }
        } else if (keyboardsOutcome._tag === 'value' && parseIosDefaultsStringList(keyboardsOutcome.raw).length > 0) {
          keyboardsRaw = keyboardsOutcome.raw
        }
        let languagesRaw: string | null = null
        if (keyboardsRaw === null) {
          const languagesOutcome = yield* readDefaultsWithRetry(deviceId, 'AppleLanguages')
          if (languagesOutcome._tag === 'error') {
            return
          }
          if (languagesOutcome._tag === 'value') {
            languagesRaw = languagesOutcome.raw
          }
        }
        const layout = iosKeyboardLayoutFromDefaults(keyboardsRaw, languagesRaw)
        if ((yield* Ref.get(runtime.layoutGeneration)) === generation) {
          yield* Ref.set(runtime.layout, layout)
          yield* Ref.set(runtime.layoutKnown, true)
        }
      }).pipe(Effect.ignore)
      const fiber = yield* read.pipe(Effect.forkDetach)
      yield* Ref.set(runtime.layoutRead, fiber)
    })

  const stopLayoutRead = (runtime: DeviceRuntime): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* Ref.update(runtime.layoutGeneration, value => value + 1)
      const fiber = yield* Ref.getAndSet(runtime.layoutRead, null)
      if (fiber !== null) {
        yield* Fiber.interrupt(fiber).pipe(Effect.ignore)
      }
    })

  const clearInputState = (runtime: DeviceRuntime): Effect.Effect<void> =>
    Ref.update(runtime.inputState, state => ({
      ...state,
      pressedUsages: new Set<number>(),
      pressedKeyUsages: new Map<string, number>(),
      pendingBottom: null,
      pointerActive: false,
      edgeActive: false,
    }))

  const closeLink = (runtime: DeviceRuntime): Effect.Effect<void> =>
    Effect.gen(function* () {
      const link = yield* Ref.get(runtime.link)
      if (link === null) {
        return
      }
      yield* Ref.set(runtime.link, null)
      const stateNow = yield* Ref.get(runtime.inputState)
      for (const usage of Array.from(stateNow.pressedUsages).reverse()) {
        yield* link.socket.send(taggedMessage(6, { type: 'up', usage })).pipe(Effect.ignore)
      }
      yield* link.socket.close.pipe(Effect.ignore)
      yield* Deferred.succeed(link.closed, undefined).pipe(Effect.ignore)
      yield* clearInputState(runtime)
    })

  const handleLinkMessage = (runtime: DeviceRuntime, link: IosLink, message: Uint8Array | string): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (typeof message !== 'string') {
        const parsed = parseTaggedMessage(message)
        if (parsed === null) {
          return
        }
        if (parsed.tag === 0x83) {
          yield* Deferred.succeed(link.admitted, undefined).pipe(Effect.ignore)
          return
        }
        if (parsed.tag === 0x82) {
          const snapshot = parseIosConfig(parsed.payload)
          if (snapshot !== null) {
            yield* updateConfig(runtime, snapshot)
          }
        }
      }
    })

  const ensureLink = (deviceId: DeviceId, runtime: DeviceRuntime): Effect.Effect<IosLink, DeviceCockpitOperationError> =>
    runtime.linkLock.withPermit(
      Effect.gen(function* () {
        const existing = yield* Ref.get(runtime.link)
        if (existing !== null) {
          return existing
        }
        const socket = yield* hub.openSocket({ path: WS_PATH(deviceId) })
        const admitted = yield* Deferred.make<void, DeviceCockpitOperationError>()
        const closed = yield* Deferred.make<void>()
        const link: IosLink = { socket, admitted, closed }
        yield* Ref.set(runtime.link, link)
        yield* socket.messages.pipe(
          Stream.runForEach(message => handleLinkMessage(runtime, link, message)),
          // oxlint-disable-next-line effect-antislop/no-silent-error-swallow -- the socket end clears the link in the ensuring step below and the closed deferred reports it
          Effect.catch(() => Effect.void),
          Effect.ensuring(
            Effect.gen(function* () {
              const current = yield* Ref.get(runtime.link)
              if (current === link) {
                yield* Ref.set(runtime.link, null)
                yield* clearInputState(runtime)
              }
              yield* Deferred.fail(link.admitted, failure('The simulator input connection closed.')).pipe(Effect.ignore)
              yield* Deferred.succeed(link.closed, undefined).pipe(Effect.ignore)
            }),
          ),
          Effect.forkDetach,
        )

        return link
      }),
    )

  const superviseLink = (deviceId: DeviceId, runtime: DeviceRuntime): Effect.Effect<void> =>
    Effect.gen(function* () {
      while (true) {
        const viewers = yield* Ref.get(runtime.viewers)
        if (viewers.length === 0) {
          return
        }
        let link = yield* Ref.get(runtime.link)
        if (link === null) {
          link = yield* ensureLink(deviceId, runtime).pipe(Effect.catch(() => Effect.succeed(null)))
        }
        if (link === null) {
          yield* Effect.sleep(Duration.seconds(1))
          continue
        }
        yield* Deferred.await(link.closed)
        if ((yield* Ref.get(runtime.viewers)).length === 0) {
          return
        }
        yield* Effect.sleep(Duration.seconds(1))
      }
    })

  const startSupervisor = (deviceId: DeviceId, runtime: DeviceRuntime): Effect.Effect<void> =>
    Effect.gen(function* () {
      const existing = yield* Ref.get(runtime.linkSupervisor)
      if (existing !== null) {
        return
      }
      const fiber = yield* superviseLink(deviceId, runtime).pipe(Effect.forkDetach)
      yield* Ref.set(runtime.linkSupervisor, fiber)
    })

  const stopSupervisor = (runtime: DeviceRuntime): Effect.Effect<void> =>
    Effect.gen(function* () {
      const fiber = yield* Ref.getAndSet(runtime.linkSupervisor, null)
      if (fiber !== null) {
        yield* Fiber.interrupt(fiber).pipe(Effect.ignore)
      }
    })

  const addViewer = (deviceId: DeviceId, runtime: DeviceRuntime, viewer: ViewerRecord): Effect.Effect<void> =>
    runtime.supervisorLock.withPermit(
      Effect.gen(function* () {
        const previousCount = yield* Ref.modify(runtime.viewers, current => [current.length, [...current, viewer]] as const)
        if (previousCount === 0) {
          yield* startSupervisor(deviceId, runtime)
        }
      }),
    )

  const removeViewer = (runtime: DeviceRuntime, viewer: ViewerRecord): Effect.Effect<void> =>
    runtime.supervisorLock.withPermit(
      Effect.gen(function* () {
        const remainingCount = yield* Ref.modify(runtime.viewers, current => {
          const next = current.filter(item => item !== viewer)
          return [next.length, next] as const
        })
        if (remainingCount === 0) {
          yield* stopSupervisor(runtime)
          yield* closeLink(runtime)
        }
      }),
    )

  const closeAllLinksAndViewers = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      const runtimes = yield* SynchronizedRef.get(runtimesRef)
      for (const runtime of runtimes.values()) {
        yield* stopLayoutRead(runtime)
        yield* stopSupervisor(runtime)
        const viewers = yield* Ref.get(runtime.viewers)
        const timestamp = yield* nowMicros
        for (const viewer of viewers) {
          yield* Queue.offer(viewer.queue, {
            _tag: 'end',
            flags: 0,
            timestamp,
            reason: END_REASON_DEVICE_CLOSED,
          }).pipe(Effect.ignore)
          yield* Queue.end(viewer.queue).pipe(Effect.ignore)
        }
        yield* closeLink(runtime)
      }
      yield* SynchronizedRef.set(runtimesRef, new Map())
    })

  const list: Effect.Effect<PlatformListResult, DeviceCockpitOperationError> = Effect.gen(function* () {
    const devices = new Map<string, Device>()
    const hubAttempt = yield* callHubJson(
      hub,
      { method: 'GET', path: '/api/devices' },
      LIST_TIMEOUT_MS,
      'The device hub did not answer within 40 seconds.',
    ).pipe(
      Effect.map(body => ({ ok: true as const, body })),
      Effect.catch(error => Effect.succeed({ ok: false as const, error })),
    )
    if (!hubAttempt.ok) {
      return { devices: [], incomplete: true, detail: hubAttempt.error.message }
    }
    mapHubSimulators(hubAttempt.body, devices)
    const simctlAttempt = yield* runXcrun(['list', 'devices', '--json'], { timeoutMs: LIST_TIMEOUT_MS }).pipe(
      Effect.map(stdout => ({ ok: true as const, stdout })),
      Effect.catch(error => Effect.succeed({ ok: false as const, error })),
    )

    if (!simctlAttempt.ok) {
      return {
        devices: [...devices.values()],
        incomplete: true,
        detail: `Could not list iOS Simulators (${simctlAttempt.error.message}).`,
      }
    }
    const simctlBody = parseJsonLine(simctlAttempt.stdout)
    if (simctlBody === null) {
      return {
        devices: [...devices.values()],
        incomplete: true,
        detail: 'Could not list iOS Simulators (xcrun simctl list devices --json did not answer JSON).',
      }
    }
    mapSimctlSimulators(simctlBody, devices)
    return { devices: [...devices.values()], incomplete: false, detail: null }
  })

  const start = (input: PlatformStartInput): Effect.Effect<Device, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      if (!input.booted) {
        const bootResult = yield* Effect.timeoutOption(
          hub.call({ method: 'POST', path: '/api/devices/boot', body: { platform: 'ios', id: input.deviceId } }),
          Duration.millis(BOOT_TIMEOUT_MS),
        )
        if (Option.isNone(bootResult)) {
          return yield* Effect.fail(
            new DeviceBootFailed({
              message: `The device hub did not respond within 130 seconds while booting the iOS simulator. CoreSimulatorService may need restarting.`,
            }),
          )
        }
        const bootResponse = bootResult.value
        const bootBody = decodeJson(bootResponse.body)
        if (bootResponse.status < 200 || bootResponse.status >= 300 || !isJsonObject(bootBody) || bootBody['ok'] !== true) {
          const diagnostics = hubErrorText(bootBody)
          const lowered = diagnostics.toLowerCase()
          const explanation = /disk|space|enospc/u.test(lowered)
            ? 'There is not enough free disk space on its device host.'
            : /timeout|timed out/u.test(lowered)
              ? 'The device did not become ready in time.'
              : 'The simulator or emulator could not start.'
          return yield* Effect.fail(
            new DeviceBootFailed({
              message: `Device ${input.deviceId} failed to boot: ${explanation}${diagnostics === '' ? '' : ` ${diagnostics}`}`,
            }),
          )
        }
      }
      const gridResult = yield* Effect.timeoutOption(
        hub.call({ method: 'POST', path: '/vendor/serve-sim/grid/api/start', body: { udid: input.deviceId } }),
        Duration.millis(GRID_START_TIMEOUT_MS),
      )
      if (Option.isNone(gridResult)) {
        return yield* opFailed('The device hub did not answer within 180 seconds while starting the simulator capture.')
      }
      const gridResponse = gridResult.value
      const gridBody = decodeJson(gridResponse.body)
      if (gridResponse.status < 200 || gridResponse.status >= 300 || (isJsonObject(gridBody) && gridBody['ok'] === false)) {
        const detail = hubErrorText(gridBody)
        return yield* opFailed(`Could not start the iOS Simulator capture.${detail === '' ? ` HTTP ${gridResponse.status}.` : ` ${detail}`}`)
      }
      yield* startLayoutRead(input.deviceId)
      const listed = yield* Effect.timeoutOption(list, Duration.millis(LIST_TIMEOUT_MS + 2000))

      if (Option.isSome(listed)) {
        const found = listed.value.devices.find(device => device.id === input.deviceId)
        if (found !== undefined) {
          return found
        }
      }
      return {
        id: input.deviceId,
        platform: 'ios',
        name: input.name === '' ? String(input.deviceId) : input.name,
        version: 'iOS',
        booted: true,
        physical: false,
      }
    })

  const endViewers = (deviceId: DeviceId, reason: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const runtime = yield* findRuntime(deviceId)
      if (runtime === null) {
        return
      }
      yield* stopSupervisor(runtime)
      const viewers = yield* Ref.get(runtime.viewers)
      const timestamp = yield* nowMicros
      for (const viewer of viewers) {
        yield* Queue.offer(viewer.queue, {
          _tag: 'end',
          flags: 0,
          timestamp,
          reason,
        }).pipe(Effect.ignore)
        yield* Queue.end(viewer.queue).pipe(Effect.ignore)
      }
      yield* closeLink(runtime)
    })

  const shutDown = (deviceId: DeviceId): Effect.Effect<void, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      yield* endViewers(deviceId, END_REASON_DEVICE_CLOSED)
      const runtime = yield* findRuntime(deviceId)
      if (runtime !== null) {
        yield* stopLayoutRead(runtime)
      }
      yield* removeRuntime(deviceId)
      const shutdownCall = yield* Effect.timeoutOption(
        hub.call({ method: 'POST', path: '/vendor/serve-sim/grid/api/shutdown', body: { udid: deviceId } }),
        Duration.millis(SHUTDOWN_TIMEOUT_MS),
      )
      if (Option.isSome(shutdownCall)) {
        const response = shutdownCall.value
        const body = decodeJson(response.body)
        if (response.status >= 200 && response.status < 300 && !(isJsonObject(body) && body['ok'] === false)) {
          return
        }
      }
      const listed = yield* Effect.timeoutOption(hub.call({ method: 'GET', path: '/api/devices' }), Duration.millis(LIST_TIMEOUT_MS))
      if (Option.isNone(listed) || listed.value.status < 200 || listed.value.status >= 300) {
        return yield* opFailed(`Device ${deviceId} could not be shut down and its state could not be checked.`)
      }
      const body = decodeJson(listed.value.body)
      let stillBooted = false
      if (isJsonObject(body)) {
        const found = (jsonArrayOf(body['simulators']) ?? []).find(item => isJsonObject(item) && item['id'] === deviceId)
        stillBooted = isJsonObject(found) && found['booted'] === true
      }
      if (stillBooted) {
        return yield* opFailed(`Device ${deviceId} is still running after shutdown.`)
      }
    })

  const detail = (deviceId: DeviceId): Effect.Effect<DeviceDetail, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const helper = yield* helperPaths().pipe(Effect.catch(() => Effect.succeed(null)))
      const statusEffect: Effect.Effect<string | null> =
        helper === null ? Effect.succeed(null) : runOptionalXcrun(['spawn', deviceId, helper.axSettings, 'status'])
      const configEffect: Effect.Effect<DeviceOrientation | null> = callHub(hub, { method: 'GET', path: CONFIG_PATH(deviceId) }, HUB_CALL_TIMEOUT_MS).pipe(
        Effect.map(response => (response.status >= 200 && response.status < 300 ? (parseIosConfigBytes(response.body)?.observedOrientation ?? null) : null)),
        Effect.catch(() => Effect.succeed(null)),
      )
      const [appearanceRaw, contentSizeRaw, contrastRaw, statusRaw, configuredOrientation] = yield* Effect.all(
        [
          runOptionalXcrun(['ui', deviceId, 'appearance']),
          runOptionalXcrun(['ui', deviceId, 'content_size']),
          runOptionalXcrun(['ui', deviceId, 'increase_contrast']),
          statusEffect,
          configEffect,
        ],
        { concurrency: 'unbounded' },
      )
      const runtime = yield* findRuntime(deviceId)
      const runtimeConfig = runtime === null ? null : yield* SubscriptionRef.get(runtime.config)

      const observedOrientation = configuredOrientation ?? (runtimeConfig !== null && runtimeConfig.initialized ? runtimeConfig.observedOrientation : null)
      const appearanceText = appearanceRaw === null ? '' : appearanceRaw.trim().toLowerCase()
      const appearance = appearanceText === 'light' || appearanceText === 'dark' ? appearanceText : null
      const contentText = contentSizeRaw === null ? '' : contentSizeRaw.trim()
      const textSize = contentText === '' ? null : contentSizeTextSize(contentText)
      const increaseContrast = contrastRaw === null ? null : parseBooleanToggle(contrastRaw)
      let status: JsonObject = {}
      if (statusRaw !== null) {
        status = parseHelperStatus(parseJsonLine(statusRaw))
      }
      const toggles = {
        reduceMotion: parseBooleanToggle(statusValue(status, 'reduce-motion', 'reduceMotion')),
        reduceTransparency: parseBooleanToggle(statusValue(status, 'reduce-transparency', 'reduceTransparency')),
        showBorders: parseBooleanToggle(statusValue(status, 'show-borders', 'showBorders')),
        voiceOver: parseBooleanToggle(statusValue(status, 'voiceover', 'voiceOver')),
      }
      return {
        deviceId,
        platform: 'ios',
        foregroundApp: null,
        appearance,
        textSize,
        reduceMotion: toggles.reduceMotion,
        increaseContrast,
        reduceTransparency: toggles.reduceTransparency,
        showBorders: toggles.showBorders,
        voiceOver: toggles.voiceOver,
        networkEnabled: null,
        liquidGlass: parseLiquidGlass(statusValue(status, 'liquid-glass', 'liquidGlass')),
        colorFilter: parseColorFilter(statusValue(status, 'color-filter', 'colorFilter')),
        orientation: observedOrientation,
        location: null,
        fold: emptyDeviceFoldState,
      }
    })

  const hingeControl = (deviceId: DeviceId, actionTag: string, pose: string): Effect.Effect<void, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const requestId = yield* Ref.updateAndGet(hingeRequestSequence, value => value + 1)
      const socket = yield* hub.openSocket({ path: WS_PATH(deviceId) })
      const exchange = Effect.gen(function* () {
        yield* socket.send(taggedMessage(16, { requestId, command: { control: 'pose', value: pose } }))
        const matching = socket.messages.pipe(
          Stream.filter((message): message is Uint8Array => typeof message !== 'string'),
          Stream.map(parseTaggedMessage),
          Stream.filter(parsed => parsed !== null && parsed.tag === 0x90 && isJsonObject(parsed.payload) && parsed.payload['requestId'] === requestId),
          Stream.runHead,
        )
        const reply = yield* Effect.timeoutOption(matching, Duration.millis(HINGE_TIMEOUT_MS))
        if (Option.isNone(reply)) {
          return yield* opFailed(`Device ${actionTag} timed out waiting for the simulator hinge.`)
        }
        if (Option.isNone(reply.value)) {
          return yield* opFailed(`Device ${actionTag} ended before the simulator answered.`)
        }
        const parsedReply = reply.value.value
        if (parsedReply === null || !isJsonObject(parsedReply.payload)) {
          return yield* opFailed(`Device ${actionTag} got an unreadable answer from the simulator.`)
        }
        const payload = parsedReply.payload
        if (payload['ok'] !== true) {
          const error = typeof payload['error'] === 'string' && payload['error'] !== '' ? payload['error'] : 'The simulator refused the hinge change.'
          return yield* Effect.fail(new DeviceActionUnavailable({ message: `Device ${actionTag} is not supported on this simulator: ${error}` }))
        }
      })
      yield* exchange.pipe(Effect.ensuring(socket.close.pipe(Effect.ignore)))
    })

  const action = (deviceId: DeviceId, actionValue: DeviceAction): Effect.Effect<DeviceDetail, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      if (!actionSupportedOn('ios', actionValue)) {
        return yield* iosActionForbidden(actionValue)
      }
      yield* Match.valueTags(actionValue, {
        setAppearance: actionValue => runXcrun(['ui', deviceId, 'appearance', actionValue.value]),
        setTextSize: actionValue => runXcrun(['ui', deviceId, 'content_size', textSizeCategory(actionValue.value)]),
        setToggle: actionValue =>
          Effect.gen(function* () {
            if (actionValue.setting === 'increaseContrast') {
              yield* runXcrun(['ui', deviceId, 'increase_contrast', actionValue.value ? 'enabled' : 'disabled'])
              return
            }
            const helper = yield* helperPaths()
            if (helper === null) {
              return yield* helperMissing(actionValue._tag)
            }
            const key = toggleHelperKey(actionValue.setting)
            if (key === null) {
              return yield* iosActionForbidden(actionValue)
            }
            yield* runXcrun(['spawn', deviceId, helper.axSettings, 'set', key, actionValue.value ? 'on' : 'off'])
          }),
        setLiquidGlass: actionValue =>
          Effect.gen(function* () {
            const helper = yield* helperPaths()
            if (helper === null) {
              return yield* helperMissing(actionValue._tag)
            }
            yield* runXcrun(['spawn', deviceId, helper.axSettings, 'set', 'liquid-glass', actionValue.value])
          }),
        setColorFilter: actionValue =>
          Effect.gen(function* () {
            const helper = yield* helperPaths()
            if (helper === null) {
              return yield* helperMissing(actionValue._tag)
            }
            yield* runXcrun(['spawn', deviceId, helper.axSettings, 'set', 'color-filter', actionValue.value])
          }),
        setLocation: actionValue => runXcrun(['location', deviceId, 'set', `${actionValue.latitude},${actionValue.longitude}`]),
        clearLocation: () => runXcrun(['location', deviceId, 'clear']),
        setPermission: actionValue =>
          Effect.gen(function* () {
            const service = permissionService(actionValue.permission)
            if (service !== null) {
              yield* runXcrun(['privacy', deviceId, actionValue.decision, service, actionValue.appId])
              return
            }
            const helper = yield* helperPaths()
            if (helper === null) {
              return yield* helperMissing(actionValue._tag)
            }
            yield* runner.run(nodePath, [helper.serveSimCli, 'permissions', actionValue.decision, actionValue.permission, actionValue.appId, '-d', deviceId], {
              timeoutMs: COMMAND_TIMEOUT_MS,
            })
          }),
        openUrl: actionValue => runXcrun(['openurl', deviceId, actionValue.url]),
        launchApp: actionValue => runXcrun(['launch', deviceId, actionValue.appId]),
        terminateApp: actionValue => runXcrun(['terminate', deviceId, actionValue.appId]),
        sendPush: actionValue => runXcrun(['push', deviceId, actionValue.appId, '-'], { stdin: pushPayloadJson(actionValue.payload) }),
        setDuoFoldShape: actionValue => hingeControl(deviceId, actionValue._tag, actionValue.shape),
        setDuoStance: actionValue => hingeControl(deviceId, actionValue._tag, actionValue.stance),
        shake: () => iosActionForbidden(actionValue),
        setOrientation: () => iosActionForbidden(actionValue),
        setFoldPosture: () => iosActionForbidden(actionValue),
      })
      return yield* detail(deviceId)
    })

  const liveFrames = (request: PlatformLiveRequest): Stream.Stream<LiveFrame, DeviceCockpitOperationError> =>
    Stream.callback<LiveFrame, DeviceCockpitOperationError>(queue =>
      Effect.gen(function* () {
        const runtime = yield* ensureRuntime(request.deviceId)
        const viewer: ViewerRecord = { queue }
        yield* addViewer(request.deviceId, runtime, viewer)
        yield* Effect.addFinalizer(() => removeViewer(runtime, viewer))
        const queueState = { ended: false }

        const lastScreenKey = yield* Ref.make<string | null>(null)
        const initialConfig = yield* SubscriptionRef.get(runtime.config)
        yield* Stream.runForEach(SubscriptionRef.changes(runtime.config), config => emitScreenIfChanged(queue, lastScreenKey, config)).pipe(Effect.forkScoped)
        yield* emitScreenIfChanged(queue, lastScreenKey, initialConfig)
        // oxlint-disable-next-line effect-antislop/no-silent-error-swallow -- the config stream and the snapshot after it keep updating; a failed initial refresh leaves the last config as before
        yield* refreshConfigFromHub(request.deviceId, runtime).pipe(Effect.catch(() => Effect.void))
        yield* emitScreenIfChanged(queue, lastScreenKey, yield* SubscriptionRef.get(runtime.config))

        const response: HubStreamResponse = yield* hub.openStream({ method: 'GET', path: STREAM_PATH(request.deviceId, request.media) })
        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.fail(failure(`The live picture stream of ${request.deviceId} answered HTTP ${response.status}.`))
        }

        let pending: Uint8Array = new Uint8Array()
        const emitRecord = (tag: number, payload: Uint8Array): Effect.Effect<void, DeviceCockpitOperationError> =>
          Effect.gen(function* () {
            if (tag === 0) {
              return
            }
            if (tag === 1) {
              if (payload.length < 4) {
                return
              }
              const timestamp = yield* nowMicros
              yield* offerViewerFrame(queue, request.media, queueState, {
                _tag: 'decoder',
                flags: 0,
                timestamp,
                decoder: { codec: codecOfDescription(payload), description: base64Of(payload) },
              })
              return
            }
            if (tag === 2 || tag === 3 || tag === 4) {
              if (payload.length + 10 > LIVE_FRAME_MAX_BYTES) {
                return yield* Effect.fail(failure(`A live picture frame is ${payload.length} bytes, over the live frame limit.`))
              }
              const timestamp = yield* nowMicros
              const kind = tag === 2 ? 'key' : tag === 3 ? 'delta' : 'jpeg'
              yield* offerViewerFrame(queue, request.media, queueState, { _tag: kind, flags: 0, timestamp, payload })
            }
          })

        const processChunk = (chunk: Uint8Array): Effect.Effect<void, DeviceCockpitOperationError> =>
          Effect.gen(function* () {
            if (request.media === 'h264') {
              const parsed = parseAvccChunk(pending, chunk)
              pending = parsed.rest
              for (const record of parsed.records) {
                yield* emitRecord(record.tag, record.payload)
              }
              if (parsed.tooLargeLength !== null) {
                return yield* Effect.fail(failure(`An AVCC frame announces ${parsed.tooLargeLength} bytes, over the ${LIVE_FRAME_MAX_BYTES} byte limit.`))
              }
              return
            }
            const parsed = parseMjpegChunk(pending, chunk)
            pending = parsed.rest
            for (const frame of parsed.frames) {
              if (frame.length + 10 > LIVE_FRAME_MAX_BYTES) {
                return yield* Effect.fail(failure(`A live JPEG frame is ${frame.length} bytes, over the live frame limit.`))
              }
              const timestamp = yield* nowMicros
              yield* offerViewerFrame(queue, request.media, queueState, { _tag: 'jpeg', flags: 0, timestamp, payload: frame })
            }
          })

        yield* Stream.runForEach(response.chunks, processChunk).pipe(
          Effect.as({ _tag: 'ended' as const }),
          Effect.catch(error => Effect.succeed({ _tag: 'failed' as const, error })),
          Effect.flatMap(outcome =>
            Effect.gen(function* () {
              if (outcome._tag === 'failed') {
                yield* Queue.fail(queue, outcome.error).pipe(Effect.ignore)
                return
              }
              const timestamp = yield* nowMicros
              yield* Queue.offer(queue, { _tag: 'end', flags: 0, timestamp, reason: END_REASON_STREAM_FAILED }).pipe(Effect.ignore)
              yield* Queue.end(queue).pipe(Effect.ignore)
            }),
          ),
          Effect.forkScoped,
        )
      }),
    )

  const input = (deviceId: DeviceId, events: ReadonlyArray<LiveInputEvent>): Effect.Effect<void, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      if (events.length === 0) {
        return
      }
      const runtime = yield* ensureRuntime(deviceId)
      yield* runtime.inputLock.withPermit(
        Effect.gen(function* () {
          const currentConfig = yield* SubscriptionRef.get(runtime.config)
          if (!currentConfig.initialized) {
            // oxlint-disable-next-line effect-antislop/no-silent-error-swallow -- input continues on the last known config; the failed refresh is retried on the next input
            yield* refreshConfigFromHub(deviceId, runtime).pipe(Effect.catch(() => Effect.void))
          }
          const configNow = yield* SubscriptionRef.get(runtime.config)
          if (configNow.inputUnavailable) {
            return yield* opFailed('Simulator input is unavailable.')
          }
          const stateNow = yield* Ref.get(runtime.inputState)
          const layoutNow = yield* Ref.get(runtime.layout)
          const translation = translateIosInputEvents(stateNow, events, configNow.observedOrientation, layoutNow)
          if (!translation.ok) {
            return yield* Effect.fail(
              new DeviceActionUnavailable({
                message: buttonUnavailableMessage(translation.unavailable),
              }),
            )
          }
          if (translation.messages.length === 0) {
            yield* Ref.set(runtime.inputState, translation.state)
            return
          }
          const link = yield* ensureLink(deviceId, runtime)
          const admitted = yield* Effect.timeoutOption(Deferred.await(link.admitted), Duration.millis(LINK_ADMITTED_TIMEOUT_MS))
          if (Option.isNone(admitted)) {
            return yield* opFailed('The simulator input connection did not become ready.')
          }
          for (const message of translation.messages) {
            yield* link.socket.send(message)
          }
          yield* Ref.set(runtime.inputState, translation.state)
        }),
      )
    })

  const availability: Effect.Effect<PlatformSupport, DeviceCockpitOperationError> = Effect.gen(function* () {
    if (environment.platform !== 'darwin') {
      return {
        available: false,
        reason: 'iOS Simulators need macOS with Xcode.',
        listIncomplete: false,
      }
    }
    if (yield* Ref.get(xcodeAvailableRef)) {
      return { available: true, reason: null, listIncomplete: false }
    }
    const developerDir = yield* runner.run('xcode-select', ['-p'], { timeoutMs: DETAIL_COMMAND_TIMEOUT_MS }).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    )
    if (!developerDir) {
      return {
        available: false,
        reason: 'Xcode command line tools were not found.',
        listIncomplete: false,
      }
    }
    const simctl = yield* runner.run('xcrun', ['--find', 'simctl'], { timeoutMs: DETAIL_COMMAND_TIMEOUT_MS }).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    )
    if (!simctl) {
      return {
        available: false,
        reason: 'Xcode was not found. Install Xcode to use iOS Simulators.',
        listIncomplete: false,
      }
    }
    yield* Ref.set(xcodeAvailableRef, true)

    return { available: true, reason: null, listIncomplete: false }
  })

  const platform: DevicePlatformShape = {
    platform: 'ios',
    availability,
    list,
    start,
    shutDown,
    detail,
    action,
    screenshot: deviceId => screenshotFor(hub, deviceId),
    accessibility: deviceId => accessibilityFor(hub, deviceId),
    eventLog: deviceId => eventLogFor(hub, deviceId),
    foregroundApp: deviceId => foregroundAppFor(hub, deviceId),
    liveFrames,
    input,
  }

  return { platform, stopAll: () => closeAllLinksAndViewers() }
})

export const makeDevicePlatformIos = (
  hub: DeviceHubShape,
  options: IosPlatformOptions = {},
): Effect.Effect<DevicePlatformShape, never, ChildProcessSpawner.ChildProcessSpawner | Path.Path> =>
  Effect.map(buildIosPlatform(hub, options), built => built.platform)

export const layerDevicePlatformIos = Layer.effect(
  DevicePlatformIos,
  Effect.gen(function* () {
    const hub = yield* DeviceHub
    const tools = yield* Effect.serviceOption(DeviceTools)
    const hubEntryPath = Option.isSome(tools) ? () => tools.value.entryPath('hub') : undefined
    const built = yield* buildIosPlatform(hub, hubEntryPath === undefined ? {} : { hubEntryPath })
    yield* Effect.addFinalizer(built.stopAll)

    return built.platform
  }),
)
