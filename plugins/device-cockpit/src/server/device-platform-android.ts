import { Host } from '@notrecode/host'
import { ChildProcessSpawner } from 'effect/process'
import { Clock, Duration, Effect, Fiber, FileSystem, Layer, Match, Option, Queue, Ref, Semaphore, Stream, SynchronizedRef } from 'effect'
import type { Cause } from 'effect'
import { actionSupportedOn } from '../domain/device-actions.ts'
import type { DeviceAction } from '../domain/device-actions.ts'
import type { PlatformListResult } from '../domain/device-agent.ts'
import { emptyDeviceFoldState } from '../domain/device-detail.ts'
import type { DeviceDetail } from '../domain/device-detail.ts'
import { DeviceActionUnavailable, DeviceBootFailed, DeviceOperationFailed, DevicePlatformUnavailable } from '../domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import type { AccessibilitySnapshot, DeviceForegroundApp } from '../domain/device-info.ts'
import type { LiveInputEvent } from '../domain/device-input.ts'
import { LIVE_FRAME_MAX_BYTES } from '../domain/device-live.ts'
import type { LiveFrame, LiveScreenInfo } from '../domain/device-live.ts'
import type { PlatformSupport } from '../domain/device-state.ts'
import { asDeviceId } from '../domain/device-values.ts'
import type { Device, DeviceId, DeviceOrientation, TextSize } from '../domain/device-values.ts'
import {
  ANDROID_EMULATOR_TOO_OLD_MESSAGE,
  commandEnvironmentOf,
  discoverAndroidSdk,
  ensureAndroidEmulatorFfmpeg,
  fsExecutableFile,
  fsPathExists,
  isAndroidEmulatorNoMetricsRefusal,
  missingAndroidEmulatorMessage,
} from './android-sdk.ts'
import type { AndroidEnvironment, AndroidSdkDiscovery } from './android-sdk.ts'
import { makeSpawnCommandRunner } from './command-runner.ts'
import type { CommandResult, CommandRunner } from './command-runner.ts'
import { translateAndroidInputEvents } from './android-input.ts'
import type { AndroidInputMessage } from './android-input.ts'
import {
  adjustOrientationForNaturalLandscape,
  androidVersionFromRelease,
  foldSensorUnsupported,
  gravityForOrientation,
  isEmulatorProps,
  lockRotationForOrientation,
  nextAndroidOrientation,
  orientationForRotation,
  orientationFromDimensions,
  parseAdbDevices,
  parseAndroidAccessibility,
  parseAvdName,
  parseDisplayRotation,
  parseFoldStatus,
  parseForegroundPackage,
  parseGetprop,
  parseHingeAngle,
  parseNetworkEnabled,
  parseNightMode,
  parseReduceMotion,
  parseSemuFrame,
  parseTextSize,
  parseWmSize,
  physicalNameFromProps,
  scanAnnexB,
  versionFromProps,
} from './android-protocol.ts'
import type { FoldStatus } from './android-protocol.ts'
import { decodeJsonBytes, isJsonObject, jsonArrayOf, parseJsonLine } from './json.ts'
import { hubErrorText } from './hub-error.ts'
import { findPngStart, parsePng } from './png.ts'
import { DeviceHub } from './device-hub.ts'
import type { DeviceHubShape, HubResponse, HubSocket } from './device-hub.ts'
import { DevicePlatformAndroid } from './device-platform.ts'
import type { DevicePlatformShape, PlatformLiveRequest, PlatformStartInput } from './device-platform.ts'
import { DeviceTools } from './device-tools.ts'
import type { DeviceToolsShape } from './device-tools.ts'

const LIST_TIMEOUT_MS = 40_000
const HUB_CALL_TIMEOUT_MS = 15_000
const BOOT_REQUEST_TIMEOUT_MS = 240_000
const BOOT_WAIT_TIMEOUT_MS = 120_000
const BOOT_POLL_MS = 1500
const BOOT_PROBE_TIMEOUT_MS = 2000
const FAILED_BOOT_CLEANUP_WAIT_MS = 30_000
const WARM_TIMEOUT_MS = 60_000
const WARM_POLL_MS = 2000
const SHUTDOWN_TIMEOUT_MS = 45_000
const SCREENSHOT_TIMEOUT_MS = 20_000
const ACCESSIBILITY_TIMEOUT_MS = 30_000
const COMMAND_TIMEOUT_MS = 10_000
const DETAIL_COMMAND_TIMEOUT_MS = 5000
const FOLD_POLL_MS = 100
const FOLD_CONFIRM_TIMEOUT_MS = 2000
const INPUT_ACK_TIMEOUT_MS = 10_000
const FOREGROUND_POLL_MS = 2000
const LIVE_API_TIMEOUT_MS = 5000
const LIST_ADB_TIMEOUT_MS = 10_000
const LIST_EMULATOR_TIMEOUT_MS = 10_000
const VIEWER_MAX_QUEUED_FRAMES = 8
const INPUT_IDLE_CLOSE_MS = 1500
const END_REASON_STREAM_FAILED = 'stream-failed'
const END_REASON_DEVICE_CLOSED = 'device-closed'

const DEFAULT_DEVICE_VERSION = 'Android'

const isEmulatorSerial = (deviceId: string): boolean => /^emulator-\d+$/u.test(deviceId)

const SHELL_ESCAPED_APOSTROPHE = String.raw`'\''`

export const shellQuote = (value: string): string => `'${value.replaceAll("'", SHELL_ESCAPED_APOSTROPHE)}'`

const nowMicros: Effect.Effect<number> = Effect.map(Clock.currentTimeMillis, millis => Math.max(0, Math.trunc(millis * 1000)))

const textDecoder = new TextDecoder()

const decodeText = (bytes: Uint8Array): string => textDecoder.decode(bytes)

export interface AndroidPlatformOptions extends AndroidEnvironment {
  readonly runner?: CommandRunner
  readonly extraBinaryDirs?: ReadonlyArray<string>
  readonly exists?: (path: string) => boolean
}

interface PermissionGroups {
  readonly [permission: string]: ReadonlyArray<string> | undefined
}

const permissionGroups: PermissionGroups = {
  camera: ['android.permission.CAMERA'],
  microphone: ['android.permission.RECORD_AUDIO'],
  photos: ['android.permission.READ_MEDIA_IMAGES', 'android.permission.READ_EXTERNAL_STORAGE'],
  contacts: ['android.permission.READ_CONTACTS', 'android.permission.WRITE_CONTACTS'],
  calendar: ['android.permission.READ_CALENDAR', 'android.permission.WRITE_CALENDAR'],
  location: ['android.permission.ACCESS_FINE_LOCATION', 'android.permission.ACCESS_COARSE_LOCATION'],
  notifications: ['android.permission.POST_NOTIFICATIONS'],
  motion: ['android.permission.ACTIVITY_RECOGNITION'],
}

const textSizeFromFontScale = (fontRaw: string | null): TextSize | null => {
  if (fontRaw === null) {
    return null
  }
  const raw = fontRaw.trim()
  if (raw === '' || raw === 'null') {
    return 'default'
  }
  return parseTextSize(raw)
}

const textSizeScale = (textSize: Extract<DeviceAction, { _tag: 'setTextSize' }>['value']): string => {
  switch (textSize) {
    case 'small':
      return '0.85'
    case 'default':
      return '1.0'
    case 'large':
      return '1.15'
    case 'extra-large':
      return '1.3'
  }
}

const androidActionForbidden = (action: DeviceAction): Effect.Effect<never, DeviceCockpitOperationError> =>
  Effect.fail(new DeviceActionUnavailable({ message: `Device ${action._tag} is not supported on Android.` }))

const normalizeDiagnostic = (text: string): string => {
  const lines = text.replaceAll('\r\n', '\n').split('\n')
  const stackAt = lines.findIndex(line => /^\s*at\s/u.test(line))
  const useful = stackAt === -1 ? lines : lines.slice(0, stackAt)
  return useful.join('\n').trim().slice(0, 2000)
}

const alreadyEndedDiagnostic = (text: string): boolean =>
  /\b(?:already\s+(?:ended|exited|stopped|terminated|closed)|(?:process|emulator)\s+(?:has\s+|had\s+|is\s+)?(?:already\s+)?(?:ended|exited|stopped|terminated|closed)|no\s+longer\s+running|not\s+running|exit(?:ed)?\s+before)\b/iu.test(
    text,
  )

const isAvdmanagerListDiagnostic = (text: string): boolean => {
  const lower = text.toLowerCase()
  return lower.includes('avdmanager') && /list[\s_-]?avd/u.test(lower)
}

const bootExplanation = (diagnostics: string): string => {
  const lowered = diagnostics.toLowerCase()
  if (isAndroidEmulatorNoMetricsRefusal(diagnostics)) {
    return ANDROID_EMULATOR_TOO_OLD_MESSAGE
  }
  if (/disk|space|enospc/u.test(lowered)) {
    return 'There is not enough free disk space on its device host.'
  }
  if (/timeout|timed out/u.test(lowered)) {
    return 'The device did not become ready in time.'
  }
  return 'The simulator or emulator could not start.'
}

const requirePhoneHelper = Effect.fnUntraced(function* (
  tools: Pick<DeviceToolsShape, 'entryPath'>,
  feature: string,
): Effect.fn.Return<void, DeviceCockpitOperationError> {
  const helper = yield* tools.entryPath('androidPhoneHelper')
  if (helper === null || helper === '') {
    return yield* Effect.fail(
      new DeviceOperationFailed({
        message: `Android phone ${feature} needs the Android phone helper (scrcpy-server 4.0), which is not installed yet. Ask the person to approve installing it in Device settings, then try again.`,
      }),
    )
  }
})

const callHub = Effect.fn('hub call')(function* (
  hub: DeviceHubShape,
  request: Parameters<DeviceHubShape['call']>[0],
  timeoutMs: number,
  timeoutMessage?: string,
): Effect.fn.Return<HubResponse, DeviceCockpitOperationError> {
  const result = yield* Effect.timeoutOption(hub.call(request), Duration.millis(timeoutMs))
  if (Option.isNone(result)) {
    return yield* Effect.fail(
      new DeviceOperationFailed({
        message: timeoutMessage ?? `The device hub did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
      }),
    )
  }

  return result.value
})

const shutdownEmulator = (hub: DeviceHubShape, deviceId: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    const timed = yield* Effect.timeoutOption(
      hub.call({ method: 'POST', path: '/api/devices/shutdown', body: { platform: 'android', id: deviceId } }),
      Duration.millis(SHUTDOWN_TIMEOUT_MS),
    )
    if (Option.isNone(timed)) {
      return
    }
    const response = timed.value
    const body = decodeJsonBytes(response.body)
    if (response.status >= 200 && response.status < 300 && !(isJsonObject(body) && body['ok'] === false)) {
      return
    }
  }).pipe(Effect.ignore)

const accessibilityFor = Effect.fn('device accessibility read')(function* (
  hub: DeviceHubShape,
  tools: Pick<DeviceToolsShape, 'entryPath'>,
  deviceId: DeviceId,
): Effect.fn.Return<AccessibilitySnapshot, DeviceCockpitOperationError> {
  const serial = String(deviceId)
  if (!isEmulatorSerial(serial)) {
    yield* requirePhoneHelper(tools, 'accessibility')
  }
  const response = yield* callHub(
    hub,
    {
      method: 'GET',
      path: `/vendor/serve-emu/api/accessibility?device=${encodeURIComponent(serial)}`,
    },
    ACCESSIBILITY_TIMEOUT_MS,
  )
  const body = decodeJsonBytes(response.body)
  if (response.status < 200 || response.status >= 300) {
    const detailText = hubErrorText(body)
    return yield* Effect.fail(
      new DeviceOperationFailed({
        message: `Accessibility is unavailable for ${serial}.${detailText === '' ? ` HTTP ${response.status}.` : ` ${detailText}`}`,
      }),
    )
  }
  const parsed = parseAndroidAccessibility(body)
  if (!parsed.ok) {
    return yield* Effect.fail(new DeviceOperationFailed({ message: `Accessibility is unavailable for ${serial}: ${parsed.error}` }))
  }

  return parsed.snapshot
})

const commandFailure = (description: string, result: CommandResult): DeviceOperationFailed => {
  const detail = result.stderr.trim() || (result.signal !== null ? `stopped by ${result.signal}` : `exit code ${result.exitCode ?? 'unknown'}`)
  return new DeviceOperationFailed({ message: `${description} failed: ${detail}` })
}

interface AvailableSdk extends AndroidSdkDiscovery {
  readonly adbPath: string
}

type InputResponse = { readonly _tag: 'ok' } | { readonly _tag: 'refused'; readonly error: string } | { readonly _tag: 'dropped' }

interface PreparedInputSend {
  readonly sendIndex: number
  readonly payload: Readonly<Record<string, string | number | boolean>>
  readonly waitForAck: boolean
  readonly pointerAction: 'down' | 'move' | 'up' | null
  readonly activeAfter: boolean
}

interface PreparedInputSends {
  readonly sends: ReadonlyArray<PreparedInputSend>
  readonly waited: ReadonlyArray<PreparedInputSend>
  readonly activeAfter: boolean
}

type InputWaitOutcome =
  | { readonly _tag: 'ok' }
  | { readonly _tag: 'refused'; readonly error: string; readonly send: PreparedInputSend; readonly completed: number }
  | { readonly _tag: 'dropped'; readonly send: PreparedInputSend; readonly completed: number }
  | { readonly _tag: 'timeout'; readonly send: PreparedInputSend; readonly completed: number }

interface InputLink {
  readonly socket: HubSocket
  readonly responses: Queue.Queue<InputResponse, Cause.Done>
  readonly reader: Ref.Ref<Fiber.Fiber<void, never> | null>
}

interface LiveViewerRecord {
  readonly viewerId: string
  readonly queue: Queue.Queue<LiveFrame, DeviceCockpitOperationError | Cause.Done>
  socket: HubSocket | null
  ended: boolean
}

interface DeviceRuntime {
  readonly inputLock: Semaphore.Semaphore
  readonly inputLink: Ref.Ref<InputLink | null>
  readonly inputIdle: Ref.Ref<Fiber.Fiber<void, never> | null>
  readonly gestureActive: Ref.Ref<boolean>
  readonly gestureLost: Ref.Ref<boolean>
  readonly viewers: Ref.Ref<ReadonlyArray<LiveViewerRecord>>
}

const amStartErrorLine = (output: string): string | null =>
  output
    .split(/\r?\n/u)
    .map(line => line.trim())
    .find(line => line.startsWith('Error:')) ?? null

const monkeyErrorLine = (output: string): string | null =>
  output
    .split(/\r?\n/u)
    .map(line => line.trim())
    .find(line => line.includes('No activities found to run')) ?? null

const endViewerRecord = Effect.fn('viewer record end')(function* (viewer: LiveViewerRecord, reason: string, clearQueued: boolean): Effect.fn.Return<void> {
  if (viewer.ended) {
    return
  }
  viewer.ended = true
  if (clearQueued) {
    while (true) {
      const polled = yield* Queue.poll(viewer.queue)
      if (Option.isNone(polled)) {
        break
      }
    }
  }
  const timestamp = yield* nowMicros
  yield* Queue.offer(viewer.queue, { _tag: 'end', flags: 0, timestamp, reason }).pipe(Effect.ignore)
  yield* Queue.end(viewer.queue).pipe(Effect.ignore)
  const socket = viewer.socket
  viewer.socket = null
  if (socket !== null) {
    yield* socket.close.pipe(Effect.ignore)
  }
})

const pushLiveFrame = Effect.fnUntraced(function* (viewer: LiveViewerRecord, frame: LiveFrame): Effect.fn.Return<boolean> {
  if (viewer.ended) {
    return false
  }
  if (frame._tag !== 'end' && (yield* Queue.size(viewer.queue)) >= VIEWER_MAX_QUEUED_FRAMES) {
    yield* endViewerRecord(viewer, END_REASON_STREAM_FAILED, true)
    return false
  }
  yield* Queue.offer(viewer.queue, frame).pipe(Effect.ignore)

  return true
})

const drainInputResponses = Effect.fnUntraced(function* (queue: Queue.Queue<InputResponse, Cause.Done>): Effect.fn.Return<ReadonlyArray<InputResponse>> {
  const items: Array<InputResponse> = []
  while (true) {
    const polled = yield* Queue.poll(queue)
    if (Option.isNone(polled)) {
      break
    }
    items.push(polled.value)
  }

  return items
})

const prepareInputSends = (messages: ReadonlyArray<AndroidInputMessage>, activeStart: boolean): PreparedInputSends => {
  let active = activeStart
  const sends: Array<PreparedInputSend> = []
  for (const [sendIndex, message] of messages.entries()) {
    let waitForAck = true
    let pointerAction: PreparedInputSend['pointerAction'] = null
    if (message.kind === 'pointer') {
      pointerAction = message.action
      if (message.action === 'down') {
        active = true
      } else if (message.action === 'move') {
        waitForAck = !active
      } else {
        waitForAck = true
        active = false
      }
    }
    const payload = waitForAck ? message.payload : { ...message.payload, ack: false }
    sends.push({ sendIndex, payload, waitForAck, pointerAction, activeAfter: active })
  }
  return {
    sends,
    waited: sends.filter(send => send.waitForAck),
    activeAfter: active,
  }
}

const waitForInputAcks = Effect.fnUntraced(function* (link: InputLink, waited: ReadonlyArray<PreparedInputSend>): Effect.fn.Return<InputWaitOutcome> {
  let completed = 0
  while (completed < waited.length) {
    const send = waited[completed]
    if (send === undefined) {
      break
    }
    const next = yield* Effect.timeoutOption(
      Queue.take(link.responses).pipe(Effect.catch(() => Effect.succeed<InputResponse>({ _tag: 'dropped' }))),
      Duration.millis(INPUT_ACK_TIMEOUT_MS),
    )
    if (Option.isNone(next)) {
      return { _tag: 'timeout' as const, send, completed }
    }
    const response = next.value
    if (response._tag === 'ok') {
      completed += 1
      continue
    }
    if (response._tag === 'dropped') {
      return { _tag: 'dropped' as const, send, completed }
    }
    return { _tag: 'refused' as const, error: response.error, send, completed }
  }

  return { _tag: 'ok' as const }
})

const sendInputSends = Effect.fnUntraced(function* (
  link: InputLink,
  sends: ReadonlyArray<PreparedInputSend>,
): Effect.fn.Return<void, DeviceCockpitOperationError> {
  for (const send of sends) {
    yield* link.socket.send(JSON.stringify(send.payload))
  }
})

const activeAfterCompleted = (waited: ReadonlyArray<PreparedInputSend>, activeBefore: boolean, completed: number): boolean => {
  if (completed === 0) {
    return activeBefore
  }
  return waited[completed - 1]?.activeAfter ?? activeBefore
}

const isPointerAlreadyDown = (error: string): boolean => error.toLowerCase().includes('pointer is already down')

const buildAndroidPlatform = Effect.fn('android platform build')(function* (
  hub: DeviceHubShape,
  tools: Pick<DeviceToolsShape, 'entryPath'>,
  options: AndroidPlatformOptions = {},
): Effect.fn.Return<
  { readonly platform: DevicePlatformShape; readonly stopAll: () => Effect.Effect<void> },
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> {
  const host = yield* Host
  const hostEnv = yield* host.env
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const env = options.env ?? hostEnv
  // SAFETY: host.platform is the Node host's platform string, whose values are all NodeJS.Platform members.
  const hostPlatform = options.platform ?? (host.platform as NodeJS.Platform)
  const homeDir = options.homeDir ?? env['HOME'] ?? env['USERPROFILE'] ?? ''
  const runner = options.runner ?? makeSpawnCommandRunner(commandEnvironmentOf(env), spawner)
  const isExecutableFile = fsExecutableFile(fs, hostPlatform)
  const cachedDevicesRef = yield* Ref.make<ReadonlyMap<string, Device>>(new Map())

  const sdkNow = (): Effect.Effect<AndroidSdkDiscovery> =>
    discoverAndroidSdk({
      env,
      platform: hostPlatform,
      homeDir,
      exists: options.exists === undefined ? fsPathExists(fs) : path => Effect.succeed(options.exists?.(path) ?? false),
    })

  const requireSdk = (): Effect.Effect<AvailableSdk, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const sdk = yield* sdkNow()
      if (!sdk.available || sdk.adbPath === null) {
        return yield* Effect.fail(new DevicePlatformUnavailable({ message: sdk.reason ?? 'Android devices are unavailable.' }))
      }

      return { ...sdk, adbPath: sdk.adbPath }
    })

  const ensureEmulatorVideo = (): Effect.Effect<void, DeviceCockpitOperationError> => {
    const ffmpegOptions =
      options.extraBinaryDirs === undefined
        ? { env, platform: hostPlatform, runner, isExecutableFile }
        : { env, platform: hostPlatform, runner, isExecutableFile, extraDirs: options.extraBinaryDirs }
    return ensureAndroidEmulatorFfmpeg(ffmpegOptions).pipe(Effect.asVoid)
  }

  const runChecked = (
    command: string,
    args: ReadonlyArray<string>,
    timeoutMs: number,
    description: string,
    maxOutputBytes?: number,
  ): Effect.Effect<CommandResult, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const commandOptions = maxOutputBytes === undefined ? { timeoutMs } : { timeoutMs, maxOutputBytes }
      const result = yield* runner.run(command, args, commandOptions)
      if (result.exitCode !== 0 || result.signal !== null) {
        return yield* Effect.fail(commandFailure(description, result))
      }

      return result
    })

  const adbShell = (
    adbPath: string,
    serial: string,
    tokens: ReadonlyArray<string>,
    timeoutMs: number = COMMAND_TIMEOUT_MS,
  ): Effect.Effect<string, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const result = yield* runChecked(adbPath, ['-s', serial, 'shell', ...tokens.map(shellQuote)], timeoutMs, `Android command on ${serial}`)

      return decodeText(result.stdout)
    })

  const adbShellResult = (
    adbPath: string,
    serial: string,
    tokens: ReadonlyArray<string>,
    timeoutMs: number,
  ): Effect.Effect<CommandResult, DeviceCockpitOperationError> => runner.run(adbPath, ['-s', serial, 'shell', ...tokens.map(shellQuote)], { timeoutMs })

  const adbShellOptional = (
    adbPath: string,
    serial: string,
    tokens: ReadonlyArray<string>,
    timeoutMs: number = DETAIL_COMMAND_TIMEOUT_MS,
  ): Effect.Effect<string | null> => adbShell(adbPath, serial, tokens, timeoutMs).pipe(Effect.catch(() => Effect.succeed(null)))

  const adbEmuResult = (
    adbPath: string,
    serial: string,
    tokens: ReadonlyArray<string>,
    timeoutMs: number,
  ): Effect.Effect<CommandResult, DeviceCockpitOperationError> => runner.run(adbPath, ['-s', serial, 'emu', ...tokens], { timeoutMs })

  const adbConsole = (
    adbPath: string,
    serial: string,
    tokens: ReadonlyArray<string>,
    timeoutMs: number = COMMAND_TIMEOUT_MS,
  ): Effect.Effect<string, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const result = yield* adbEmuResult(adbPath, serial, tokens, timeoutMs)
      if (result.exitCode !== 0 || result.signal !== null) {
        return yield* Effect.fail(commandFailure(`Android emulator console command on ${serial}`, result))
      }
      const stdout = decodeText(result.stdout)
      if (/\bKO:/u.test(stdout)) {
        return yield* Effect.fail(new DeviceOperationFailed({ message: `Android emulator console refused the command: ${stdout.trim()}` }))
      }

      return stdout
    })

  const runtimesRef = yield* SynchronizedRef.make(new Map<string, DeviceRuntime>())

  const ensureRuntime = (deviceId: DeviceId): Effect.Effect<DeviceRuntime> =>
    SynchronizedRef.modifyEffect(runtimesRef, current => {
      const existing = current.get(String(deviceId))
      if (existing !== undefined) {
        return Effect.succeed([existing, current] as const)
      }
      return Effect.gen(function* () {
        const inputLock = yield* Semaphore.make(1)
        const inputLink = yield* Ref.make<InputLink | null>(null)
        const inputIdle = yield* Ref.make<Fiber.Fiber<void, never> | null>(null)
        const gestureActive = yield* Ref.make(false)
        const gestureLost = yield* Ref.make(false)
        const viewers = yield* Ref.make<ReadonlyArray<LiveViewerRecord>>([])

        const runtime: DeviceRuntime = { inputLock, inputLink, inputIdle, gestureActive, gestureLost, viewers }
        const next = new Map(current)
        next.set(String(deviceId), runtime)
        return [runtime, next] as const
      })
    })

  const findRuntime = (deviceId: DeviceId): Effect.Effect<DeviceRuntime | null> =>
    Effect.map(SynchronizedRef.get(runtimesRef), current => current.get(String(deviceId)) ?? null)

  const removeRuntime = (deviceId: DeviceId): Effect.Effect<void> =>
    SynchronizedRef.update(runtimesRef, current => {
      const next = new Map(current)
      next.delete(String(deviceId))
      return next
    })

  const closeInputLinkUnlocked = (runtime: DeviceRuntime): Effect.Effect<void> =>
    Effect.gen(function* () {
      const link = yield* Ref.getAndSet(runtime.inputLink, null)
      if (link === null) {
        return
      }
      const reader = yield* Ref.get(link.reader)
      if (reader !== null) {
        yield* Fiber.interrupt(reader).pipe(Effect.ignore)
      }
      yield* link.socket.close.pipe(Effect.ignore)
      yield* Queue.end(link.responses).pipe(Effect.ignore)
      yield* Ref.set(runtime.gestureActive, false)
    })

  const ensureInputLinkUnlocked = (deviceId: DeviceId, runtime: DeviceRuntime): Effect.Effect<InputLink, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const existing = yield* Ref.get(runtime.inputLink)
      if (existing !== null) {
        return existing
      }
      const socket = yield* hub.openSocket({
        path: `/vendor/serve-emu/ws?device=${encodeURIComponent(String(deviceId))}&video=0`,
      })
      const responses = yield* Queue.unbounded<InputResponse, Cause.Done>()
      const readerRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null)
      const link: InputLink = { socket, responses, reader: readerRef }
      yield* Ref.set(runtime.inputLink, link)
      const readerEffect = socket.messages.pipe(
        Stream.runForEach(message =>
          Effect.gen(function* () {
            if (typeof message !== 'string') {
              return
            }
            const parsed = parseJsonLine(message)
            if (!isJsonObject(parsed) || typeof parsed['ok'] !== 'boolean') {
              return
            }
            const response: InputResponse =
              parsed['ok'] === true
                ? { _tag: 'ok' }
                : {
                    _tag: 'refused',
                    error: typeof parsed['error'] === 'string' && parsed['error'] !== '' ? parsed['error'] : 'The device refused the input.',
                  }
            yield* Queue.offer(responses, response).pipe(Effect.ignore)
          }),
        ),
        Effect.catchCause(() => Effect.void),
        Effect.ensuring(
          Effect.gen(function* () {
            const current = yield* Ref.get(runtime.inputLink)
            if (current === link) {
              yield* Ref.set(runtime.inputLink, null)
              const active = yield* Ref.get(runtime.gestureActive)
              if (active) {
                yield* Ref.set(runtime.gestureLost, true)
              }
              yield* Ref.set(runtime.gestureActive, false)
              yield* Queue.offer(responses, { _tag: 'dropped' }).pipe(Effect.ignore)
            }
            yield* Queue.end(responses).pipe(Effect.ignore)
          }),
        ),
      )
      const fiber = yield* Effect.forkDetach(readerEffect)
      yield* Ref.set(readerRef, fiber)

      return link
    })

  const cancelInputIdle = (runtime: DeviceRuntime): Effect.Effect<void> =>
    Effect.gen(function* () {
      const fiber = yield* Ref.getAndSet(runtime.inputIdle, null)
      if (fiber !== null) {
        yield* Fiber.interrupt(fiber).pipe(Effect.ignore)
      }
    })

  const scheduleInputIdle = (runtime: DeviceRuntime): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* cancelInputIdle(runtime)
      const fiber = yield* Effect.forkDetach(
        Effect.gen(function* () {
          yield* Effect.sleep(Duration.millis(INPUT_IDLE_CLOSE_MS))
          yield* runtime.inputLock.withPermit(
            Effect.gen(function* () {
              const viewers = yield* Ref.get(runtime.viewers)
              if (viewers.length === 0) {
                yield* closeInputLinkUnlocked(runtime)
              }
            }),
          )
        }),
      )
      yield* Ref.set(runtime.inputIdle, fiber)
    })

  const addViewer = (deviceId: DeviceId, runtime: DeviceRuntime, viewer: LiveViewerRecord): Effect.Effect<void> =>
    runtime.inputLock.withPermit(
      Effect.gen(function* () {
        yield* Ref.update(runtime.viewers, list => [...list, viewer])
        yield* cancelInputIdle(runtime)
        // oxlint-disable-next-line effect-antislop/no-silent-error-swallow -- adding a viewer is best effort; the input path opens the link and reports any failure
        yield* ensureInputLinkUnlocked(deviceId, runtime).pipe(Effect.catch(() => Effect.void))
      }),
    )

  const removeViewer = (runtime: DeviceRuntime, viewer: LiveViewerRecord): Effect.Effect<void> =>
    runtime.inputLock.withPermit(
      Effect.gen(function* () {
        const remaining = yield* Ref.modify(runtime.viewers, list => {
          const next = list.filter(item => item !== viewer)
          return [next, next] as const
        })
        if (remaining.length === 0) {
          yield* cancelInputIdle(runtime)
          yield* closeInputLinkUnlocked(runtime)
        }
      }),
    )

  const endDeviceRuntime = (deviceId: DeviceId, reason: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const runtime = yield* findRuntime(deviceId)
      if (runtime === null) {
        return
      }
      yield* runtime.inputLock.withPermit(
        Effect.gen(function* () {
          yield* cancelInputIdle(runtime)
          const viewers = yield* Ref.get(runtime.viewers)
          for (const viewer of viewers) {
            yield* endViewerRecord(viewer, reason, false)
          }
          yield* closeInputLinkUnlocked(runtime)
        }),
      )
      yield* removeRuntime(deviceId)
    })

  const stopAll = (): Effect.Effect<void> =>
    Effect.gen(function* () {
      const runtimes = yield* SynchronizedRef.get(runtimesRef)
      for (const runtime of runtimes.values()) {
        yield* runtime.inputLock.withPermit(
          Effect.gen(function* () {
            yield* cancelInputIdle(runtime)
            const viewers = yield* Ref.get(runtime.viewers)
            for (const viewer of viewers) {
              yield* endViewerRecord(viewer, END_REASON_DEVICE_CLOSED, false)
            }
            yield* closeInputLinkUnlocked(runtime)
          }),
        )
      }
      yield* SynchronizedRef.set(runtimesRef, new Map())
    })

  const readAdbDevices = (
    adbPath: string,
    timeoutMs: number = BOOT_PROBE_TIMEOUT_MS,
  ): Effect.Effect<ReadonlyArray<{ readonly serial: string; readonly state: string }>> =>
    runner.run(adbPath, ['devices', '-l'], { timeoutMs }).pipe(
      Effect.map(result => (result.exitCode === 0 && result.signal === null ? parseAdbDevices(decodeText(result.stdout)) : [])),
      Effect.catch(() => Effect.succeed([])),
    )

  const serialListed = (adbPath: string, serial: string, timeoutMs: number = BOOT_PROBE_TIMEOUT_MS): Effect.Effect<boolean> =>
    Effect.map(readAdbDevices(adbPath, timeoutMs), devices => devices.some(device => device.serial === serial))

  const list: Effect.Effect<PlatformListResult, DeviceCockpitOperationError> = Effect.gen(function* () {
    const sdk = yield* sdkNow()
    if (!sdk.available || sdk.adbPath === null) {
      return yield* Effect.fail(new DevicePlatformUnavailable({ message: sdk.reason ?? 'Android devices are unavailable.' }))
    }
    const adbPath = sdk.adbPath
    const devices = new Map<string, Device>()
    const diagnostics: Array<string> = []
    let listingFailed = false

    const hubAttempt = yield* Effect.gen(function* () {
      const timed = yield* Effect.timeoutOption(hub.call({ method: 'GET', path: '/api/devices' }), Duration.millis(LIST_TIMEOUT_MS))

      if (Option.isNone(timed)) {
        return { ok: false as const, message: 'The device hub did not answer within 40 seconds.' }
      }
      const response = timed.value
      if (response.status < 200 || response.status >= 300) {
        return { ok: false as const, message: `The device hub answered HTTP ${response.status} for the device list.` }
      }
      const body = decodeJsonBytes(response.body)
      if (body === null) {
        return { ok: false as const, message: 'The device hub answered an unreadable device list.' }
      }
      return { ok: true as const, body }
    }).pipe(Effect.catch(error => Effect.succeed({ ok: false as const, message: error.message })))

    if (!hubAttempt.ok) {
      return { devices: [], incomplete: true, detail: hubAttempt.message }
    }

    for (const raw of jsonArrayOf(isJsonObject(hubAttempt.body) ? hubAttempt.body['emulators'] : null) ?? []) {
      if (!isJsonObject(raw)) {
        continue
      }
      const rawPlatform = raw['platform']
      if (rawPlatform !== undefined && rawPlatform !== 'android') {
        continue
      }
      const rawId = raw['id']
      if (typeof rawId !== 'string' || rawId.trim() === '' || devices.has(rawId)) {
        continue
      }
      const rawName = raw['name']
      const rawVersion = raw['version']
      devices.set(rawId, {
        id: asDeviceId(rawId),
        platform: 'android',
        name: typeof rawName === 'string' && rawName.trim() !== '' ? rawName : rawId,
        version: typeof rawVersion === 'string' && rawVersion.trim() !== '' ? rawVersion : DEFAULT_DEVICE_VERSION,
        booted: raw['booted'] === true,
        physical: raw['physical'] === true,
      })
    }

    let avdmanagerFailed = false
    for (const item of jsonArrayOf(isJsonObject(hubAttempt.body) ? hubAttempt.body['errors'] : null) ?? []) {
      const rawText =
        typeof item === 'string'
          ? item
          : isJsonObject(item)
            ? typeof item['message'] === 'string'
              ? item['message']
              : typeof item['error'] === 'string'
                ? item['error']
                : ''
            : ''
      if (rawText.trim() === '') {
        continue
      }
      const lower = rawText.toLowerCase()
      if (lower.trimStart().startsWith('[apple-utils]')) {
        continue
      }
      if (lower.includes('avdmanager') && /list[\s_-]?avd/u.test(lower)) {
        avdmanagerFailed = true
        continue
      }
      if (lower.includes('[android-utils] failed to list devices') || lower.includes('failed to list devices')) {
        listingFailed = true
      }
      if (lower.includes('coresimulator') && lower.includes('enoent')) {
        continue
      }
      const normalized = normalizeDiagnostic(rawText)
      if (normalized !== '') {
        diagnostics.push(normalized)
      }
    }

    if (avdmanagerFailed) {
      const fallback = yield* Effect.gen(function* () {
        const result = yield* runner.run(adbPath, ['devices', '-l'], { timeoutMs: LIST_ADB_TIMEOUT_MS })

        if (result.exitCode !== 0 || result.signal !== null) {
          return { ok: false as const }
        }
        return { ok: true as const, lines: parseAdbDevices(decodeText(result.stdout)) }
      }).pipe(Effect.catch(() => Effect.succeed({ ok: false as const })))
      if (!fallback.ok) {
        diagnostics.push('Could not list Android devices (adb devices -l).')
        listingFailed = true
      } else {
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each probe is a host command and the devices keep their listed order
        for (const line of fallback.lines) {
          if (line.state !== 'device' || devices.has(line.serial)) {
            continue
          }
          const propsResult = yield* adbShellResult(adbPath, line.serial, ['getprop'], 5000).pipe(Effect.catch(() => Effect.succeed(null)))
          if (propsResult === null || propsResult.exitCode !== 0 || propsResult.signal !== null) {
            continue
          }
          const props = parseGetprop(decodeText(propsResult.stdout))
          const emulator = isEmulatorProps(props)
          let name: string
          if (emulator) {
            const avdResult = yield* adbEmuResult(adbPath, line.serial, ['avd', 'name'], 5000).pipe(Effect.catch(() => Effect.succeed(null)))
            const avdName = avdResult !== null && avdResult.exitCode === 0 && avdResult.signal === null ? parseAvdName(decodeText(avdResult.stdout)) : null
            name = avdName ?? line.serial
          } else {
            name = physicalNameFromProps(props, line.serial)
          }
          devices.set(line.serial, {
            id: asDeviceId(line.serial),
            platform: 'android',
            name,
            version: versionFromProps(props),
            booted: true,
            physical: !emulator,
          })
        }
      }
    }

    if (sdk.emulatorPath !== null) {
      const emulatorAttempt = yield* runner.run(sdk.emulatorPath, ['-list-avds'], { timeoutMs: LIST_EMULATOR_TIMEOUT_MS }).pipe(
        Effect.map(result => ({
          ok: result.exitCode === 0 && result.signal === null,
          exitCode: result.exitCode ?? -1,
          stdout: result.exitCode === 0 ? decodeText(result.stdout) : '',
        })),
        Effect.catch(() => Effect.succeed({ ok: false, exitCode: -1, stdout: '' })),
      )
      if (!emulatorAttempt.ok) {
        diagnostics.push(
          `Could not list Android virtual devices (emulator -list-avds, exit code ${emulatorAttempt.exitCode}). Discovered devices remain available.`,
        )
        listingFailed = true
      } else {
        for (const rawLine of emulatorAttempt.stdout.split(/\r?\n/u)) {
          const name = rawLine.trim()
          if (name === '' || /^(?:INFO|WARNING|ERROR)\s+\|/u.test(name) || devices.has(name)) {
            continue
          }
          const duplicate = [...devices.values()].some(device => device.platform === 'android' && device.name === name)
          if (duplicate) {
            continue
          }
          devices.set(name, {
            id: asDeviceId(name),
            platform: 'android',
            name,
            version: DEFAULT_DEVICE_VERSION,
            booted: false,
            physical: false,
          })
        }
      }
    }

    const resultDevices = [...devices.values()]
    const previous = yield* Ref.get(cachedDevicesRef)
    const next = new Map<string, Device>(listingFailed ? previous : [])
    for (const device of resultDevices) {
      next.set(device.id, device)
    }
    yield* Ref.set(cachedDevicesRef, next)

    return {
      devices: resultDevices,
      incomplete: listingFailed,
      detail: diagnostics.length === 0 ? null : diagnostics.join('\n'),
    }
  })

  const waitForSerialAppear = (adbPath: string, serial: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + FAILED_BOOT_CLEANUP_WAIT_MS
      while (true) {
        if (yield* serialListed(adbPath, serial)) {
          return true
        }
        const now = yield* Clock.currentTimeMillis
        if (now >= deadline) {
          return false
        }
        yield* Effect.sleep(Duration.millis(BOOT_POLL_MS))
      }
    })

  const cleanupFailedBoot = (sdk: AvailableSdk, serial: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (yield* waitForSerialAppear(sdk.adbPath, serial)) {
        yield* shutdownEmulator(hub, serial)
      }
    }).pipe(Effect.ignore)

  const waitForBootCompleted = (adbPath: string, serial: string): Effect.Effect<'ready' | 'slow' | 'exited'> =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + BOOT_WAIT_TIMEOUT_MS
      let omissions = 0
      while (true) {
        const listed = yield* serialListed(adbPath, serial)
        omissions = listed ? 0 : omissions + 1
        if (omissions >= 2) {
          return 'exited'
        }
        const probe = yield* adbShellResult(adbPath, serial, ['getprop', 'sys.boot_completed'], BOOT_PROBE_TIMEOUT_MS).pipe(
          Effect.catch(() => Effect.succeed(null)),
        )
        if (probe !== null && probe.exitCode === 0 && probe.signal === null && decodeText(probe.stdout).trim() === '1') {
          return 'ready'
        }
        if ((yield* Clock.currentTimeMillis) >= deadline) {
          return 'slow'
        }
        yield* Effect.sleep(Duration.millis(BOOT_POLL_MS))
      }
    })

  type WarmOutcome = { readonly _tag: 'ready' } | { readonly _tag: 'exited' } | { readonly _tag: 'failed'; readonly message: string }

  const warmEmulatorStream = (adbPath: string, serial: string): Effect.Effect<WarmOutcome> =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + WARM_TIMEOUT_MS
      let omissions = 0
      while (true) {
        const health = yield* hub.call({ method: 'GET', path: `/vendor/serve-emu/health?device=${encodeURIComponent(serial)}` }).pipe(
          Effect.timeoutOption(Duration.millis(HUB_CALL_TIMEOUT_MS)),
          Effect.catch(() => Effect.succeed(Option.none<HubResponse>())),
        )
        if (Option.isSome(health)) {
          const response = health.value
          const body = decodeJsonBytes(response.body)
          if (response.status >= 200 && response.status < 300) {
            if (isJsonObject(body) && body['ok'] === true) {
              const status = body['status']
              if (status === undefined || status === null || status === 'streaming') {
                return { _tag: 'ready' }
              }
              const detail = hubErrorText(body)
              return {
                _tag: 'failed',
                message: `Could not start the Android device stream.${detail === '' ? ` The stream status is ${String(status)}.` : ` ${detail}`}`,
              }
            }
            const detail = hubErrorText(body)
            return { _tag: 'failed', message: `Could not start the Android device stream.${detail === '' ? '' : ` ${detail}`}` }
          }
          if (response.status !== 503) {
            const detail = hubErrorText(body)
            return {
              _tag: 'failed',
              message: `Could not start the Android device stream.${detail === '' ? ` HTTP ${response.status}.` : ` ${detail}`}`,
            }
          }
        }
        if (!(yield* serialListed(adbPath, serial))) {
          omissions += 1
        } else {
          omissions = 0
        }
        if (omissions >= 2) {
          return { _tag: 'exited' }
        }
        if ((yield* Clock.currentTimeMillis) >= deadline) {
          return { _tag: 'failed', message: 'The Android device stream did not become ready within 60 seconds.' }
        }
        yield* Effect.sleep(Duration.millis(WARM_POLL_MS))
      }
    })

  const start = (input: PlatformStartInput): Effect.Effect<Device, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const sdk = yield* requireSdk()
      const cached = (yield* Ref.get(cachedDevicesRef)).get(input.deviceId)
      const physical = cached?.physical ?? !isEmulatorSerial(input.deviceId)
      if (input.booted) {
        if (!physical) {
          yield* ensureEmulatorVideo()
        }
        return (
          cached ?? {
            id: input.deviceId,
            platform: 'android',
            name: input.name === '' ? String(input.deviceId) : input.name,
            version: DEFAULT_DEVICE_VERSION,
            booted: true,
            physical,
          }
        )
      }
      if (sdk.emulatorPath === null) {
        return yield* Effect.fail(
          new DeviceBootFailed({
            message: `Device ${input.deviceId} failed to boot: The simulator or emulator could not start. The Android emulator is not installed in ${sdk.root ?? 'the Android SDK'}.`,
          }),
        )
      }
      yield* ensureEmulatorVideo()
      if (hostPlatform === 'win32' && sdk.emulatorPath !== null) {
        const probe = yield* runner
          .run(sdk.emulatorPath, ['-no-metrics', '-version'], { timeoutMs: BOOT_PROBE_TIMEOUT_MS })
          .pipe(Effect.catch(() => Effect.succeed(null)))
        if (probe !== null && isAndroidEmulatorNoMetricsRefusal(`${decodeText(probe.stdout)}\n${probe.stderr}`)) {
          return yield* Effect.fail(new DeviceBootFailed({ message: ANDROID_EMULATOR_TOO_OLD_MESSAGE }))
        }
      }
      const bootCall = yield* Effect.timeoutOption(
        hub.call({ method: 'POST', path: '/api/devices/boot', body: { platform: 'android', id: input.deviceId, name: input.name } }),
        Duration.millis(BOOT_REQUEST_TIMEOUT_MS),
      )
      if (Option.isNone(bootCall)) {
        return yield* Effect.fail(
          new DeviceBootFailed({
            message: `Device ${input.deviceId} failed to boot: The device did not become ready in time. The device hub did not respond within 240 seconds while booting the Android emulator.`,
          }),
        )
      }
      const response = bootCall.value
      const body = decodeJsonBytes(response.body)
      const succeeded = response.status >= 200 && response.status < 300 && isJsonObject(body) && body['ok'] === true
      if (!succeeded) {
        const diagnostics =
          hubErrorText(body, { omit: isAvdmanagerListDiagnostic }) ||
          (response.status < 200 || response.status >= 300 ? `The device hub answered HTTP ${response.status}.` : 'The device hub could not boot the emulator.')
        const bodySerial = isJsonObject(body)
          ? [body['serial'], body['id']].find(value => typeof value === 'string' && /^emulator-\d+$/u.test(value))
          : undefined
        const serial = typeof bodySerial === 'string' ? bodySerial : /emulator-\d+/u.exec(diagnostics)?.[0]
        if (serial !== undefined && !alreadyEndedDiagnostic(diagnostics)) {
          yield* cleanupFailedBoot(sdk, serial)
        }
        const explanation = bootExplanation(diagnostics)
        if (explanation === ANDROID_EMULATOR_TOO_OLD_MESSAGE) {
          return yield* Effect.fail(new DeviceBootFailed({ message: ANDROID_EMULATOR_TOO_OLD_MESSAGE }))
        }
        return yield* Effect.fail(
          new DeviceBootFailed({
            message: `Device ${input.deviceId} failed to boot: ${explanation}${diagnostics === '' ? '' : ` ${diagnostics}`}`,
          }),
        )
      }
      const rawSerial = isJsonObject(body) ? (body['serial'] ?? body['id']) : null
      if (typeof rawSerial !== 'string' || rawSerial === '') {
        return yield* Effect.fail(
          new DeviceBootFailed({ message: `Device ${input.deviceId} failed to boot: The device hub did not name the started emulator.` }),
        )
      }
      const bootState = yield* waitForBootCompleted(sdk.adbPath, rawSerial)
      if (bootState === 'exited') {
        return yield* Effect.fail(
          new DeviceBootFailed({
            message: `Device ${input.deviceId} failed to boot: The simulator or emulator could not start. The emulator exited before Android finished starting.`,
          }),
        )
      }
      const warm = yield* warmEmulatorStream(sdk.adbPath, rawSerial)
      if (warm._tag === 'exited') {
        return yield* Effect.fail(
          new DeviceBootFailed({
            message: `Device ${input.deviceId} failed to boot: The simulator or emulator could not start. The emulator exited before the stream was ready.`,
          }),
        )
      }
      if (warm._tag === 'failed') {
        return yield* Effect.fail(new DeviceOperationFailed({ message: warm.message }))
      }
      const releaseResult = yield* adbShellResult(sdk.adbPath, rawSerial, ['getprop', 'ro.build.version.release'], BOOT_PROBE_TIMEOUT_MS).pipe(
        Effect.catch(() => Effect.succeed(null)),
      )
      const release = releaseResult !== null && releaseResult.exitCode === 0 && releaseResult.signal === null ? decodeText(releaseResult.stdout) : null
      const version = release !== null && release.trim() !== '' ? androidVersionFromRelease(release) : (cached?.version ?? DEFAULT_DEVICE_VERSION)
      const device: Device = {
        id: asDeviceId(rawSerial),
        platform: 'android',
        name: input.name === '' ? String(input.deviceId) : input.name,
        version,
        booted: true,
        physical: false,
      }
      yield* Ref.update(cachedDevicesRef, map => new Map(map).set(device.id, device))

      return device
    })

  const shutDown = (deviceId: DeviceId): Effect.Effect<void, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const sdk = yield* requireSdk()
      const cached = (yield* Ref.get(cachedDevicesRef)).get(deviceId)
      const serial = String(deviceId)
      const listedDevices = yield* runner.run(sdk.adbPath, ['devices', '-l'], { timeoutMs: 5000 }).pipe(
        Effect.map(result => {
          if (result.exitCode !== 0 || result.signal !== null) {
            return null
          }
          return parseAdbDevices(decodeText(result.stdout))
        }),
        Effect.catch(() => Effect.succeed(null)),
      )
      if (cached?.physical === true) {
        return yield* Effect.fail(new DeviceOperationFailed({ message: `Device ${serial} is a physical device and cannot be shut down.` }))
      }
      if (listedDevices === null) {
        if (cached !== undefined && !cached.booted) {
          return
        }
        return yield* Effect.fail(new DeviceOperationFailed({ message: `Device shutdown failed: could not check whether ${serial} is running.` }))
      }
      const listed = listedDevices.some(device => device.serial === serial)
      if (!listed) {
        return
      }
      if (!isEmulatorSerial(serial)) {
        return yield* Effect.fail(new DeviceOperationFailed({ message: `Device ${serial} is a physical device and cannot be shut down.` }))
      }
      const markNotBooted = (): Effect.Effect<void> =>
        Ref.update(cachedDevicesRef, map => {
          const next = new Map(map)
          const existing = next.get(deviceId)
          if (existing !== undefined) {
            next.set(deviceId, { ...existing, booted: false })
          }
          return next
        })
      yield* endDeviceRuntime(deviceId, END_REASON_DEVICE_CLOSED)
      const outcome = yield* hub.call({ method: 'POST', path: '/api/devices/shutdown', body: { platform: 'android', id: serial } }).pipe(
        Effect.timeoutOption(Duration.millis(SHUTDOWN_TIMEOUT_MS)),
        Effect.map(option => (Option.isSome(option) ? { _tag: 'response' as const, response: option.value } : { _tag: 'timeout' as const })),
        Effect.catch(error => Effect.succeed({ _tag: 'error' as const, message: error.message })),
      )
      let failureDetail: string
      if (outcome._tag === 'response') {
        const body = decodeJsonBytes(outcome.response.body)
        if (outcome.response.status >= 200 && outcome.response.status < 300 && !(isJsonObject(body) && body['ok'] === false)) {
          yield* markNotBooted()
          return
        }
        failureDetail = hubErrorText(body) || `HTTP ${outcome.response.status}`
      } else if (outcome._tag === 'timeout') {
        failureDetail = 'The device hub did not answer within 45 seconds.'
      } else {
        failureDetail = outcome.message
      }
      const stillListed = yield* serialListed(sdk.adbPath, serial, 5000)
      if (!stillListed) {
        yield* markNotBooted()
        return
      }
      return yield* Effect.fail(new DeviceOperationFailed({ message: `Device shutdown failed: ${failureDetail}` }))
    })

  const readObservedOrientation = (adbPath: string, deviceId: DeviceId): Effect.Effect<DeviceOrientation | null> =>
    Effect.gen(function* () {
      const serial = String(deviceId)
      const sizeRaw = yield* adbShellOptional(adbPath, serial, ['wm', 'size'], DETAIL_COMMAND_TIMEOUT_MS)
      const displaysRaw = yield* adbShellOptional(adbPath, serial, ['dumpsys', 'window', 'displays'], DETAIL_COMMAND_TIMEOUT_MS)

      if (sizeRaw === null || displaysRaw === null) {
        return null
      }
      const size = parseWmSize(sizeRaw)
      const rotation = parseDisplayRotation(displaysRaw)
      if (size === null || rotation === null) {
        return null
      }
      return orientationForRotation(rotation, size.width > size.height)
    })

  const readFoldSensor = (
    adbPath: string,
    deviceId: DeviceId,
  ): Effect.Effect<
    { readonly readable: true; readonly supported: boolean; readonly stdout: string } | { readonly readable: false; readonly message: string }
  > =>
    adbEmuResult(adbPath, String(deviceId), ['sensor', 'get', 'hinge-angle0'], DETAIL_COMMAND_TIMEOUT_MS).pipe(
      Effect.map(result => {
        const stdout = decodeText(result.stdout)
        const stderr = result.stderr.trim()
        if (foldSensorUnsupported(stdout) || foldSensorUnsupported(stderr)) {
          return { readable: true as const, supported: false, stdout }
        }
        if (result.exitCode !== 0 || result.signal !== null) {
          return { readable: false as const, message: stderr || `exit code ${result.exitCode ?? 'unknown'}` }
        }
        const angle = parseHingeAngle(stdout)
        return { readable: true as const, supported: angle !== null, stdout }
      }),
      Effect.catch(error => Effect.succeed({ readable: false as const, message: error.message })),
    )

  const readFoldStatus = (adbPath: string, deviceId: DeviceId): Effect.Effect<FoldStatus> =>
    Effect.gen(function* () {
      if (!isEmulatorSerial(String(deviceId))) {
        return { supported: false, posture: null }
      }
      const sensor = yield* readFoldSensor(adbPath, deviceId)
      if (!sensor.readable || !sensor.supported) {
        return { supported: false, posture: null }
      }
      const stateRaw = yield* adbShellOptional(adbPath, String(deviceId), ['cmd', 'device_state', 'base-state'], DETAIL_COMMAND_TIMEOUT_MS)

      return parseFoldStatus(sensor.stdout, stateRaw)
    })

  const detail = (deviceId: DeviceId): Effect.Effect<DeviceDetail, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const sdk = yield* requireSdk()
      const adbPath = sdk.adbPath
      const serial = String(deviceId)
      const [nightRaw, fontRaw, animatorRaw, wifiRaw, windowRaw, sizeRaw, displaysRaw, fold] = yield* Effect.all(
        [
          adbShellOptional(adbPath, serial, ['cmd', 'uimode', 'night'], DETAIL_COMMAND_TIMEOUT_MS),
          adbShellOptional(adbPath, serial, ['settings', 'get', 'system', 'font_scale'], DETAIL_COMMAND_TIMEOUT_MS),
          adbShellOptional(adbPath, serial, ['settings', 'get', 'global', 'animator_duration_scale'], DETAIL_COMMAND_TIMEOUT_MS),
          adbShellOptional(adbPath, serial, ['settings', 'get', 'global', 'wifi_on'], DETAIL_COMMAND_TIMEOUT_MS),
          adbShellOptional(adbPath, serial, ['dumpsys', 'window'], DETAIL_COMMAND_TIMEOUT_MS),
          adbShellOptional(adbPath, serial, ['wm', 'size'], DETAIL_COMMAND_TIMEOUT_MS),
          adbShellOptional(adbPath, serial, ['dumpsys', 'window', 'displays'], DETAIL_COMMAND_TIMEOUT_MS),
          readFoldStatus(adbPath, deviceId),
        ],
        { concurrency: 'unbounded' },
      )

      const size = sizeRaw === null ? null : parseWmSize(sizeRaw)
      const rotation = displaysRaw === null ? null : parseDisplayRotation(displaysRaw)
      const orientation = size !== null && rotation !== null ? orientationForRotation(rotation, size.width > size.height) : null
      return {
        deviceId,
        platform: 'android',
        foregroundApp: windowRaw === null ? null : parseForegroundPackage(windowRaw),
        appearance: parseNightMode(nightRaw),
        textSize: textSizeFromFontScale(fontRaw),
        reduceMotion: parseReduceMotion(animatorRaw),
        increaseContrast: null,
        reduceTransparency: null,
        showBorders: null,
        voiceOver: null,
        networkEnabled: parseNetworkEnabled(wifiRaw),
        liquidGlass: null,
        colorFilter: null,
        orientation,
        location: null,
        fold: {
          shape: emptyDeviceFoldState.shape,
          stance: emptyDeviceFoldState.stance,
          posture: fold.posture,
        },
      }
    })

  const applyOrientation = (adbPath: string, deviceId: DeviceId, requested: DeviceOrientation): Effect.Effect<void, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const serial = String(deviceId)
      const sizeText = yield* adbShell(adbPath, serial, ['wm', 'size'], DETAIL_COMMAND_TIMEOUT_MS)
      const size = parseWmSize(sizeText)
      if (size === null) {
        return yield* Effect.fail(new DeviceOperationFailed({ message: `Could not read the display size of ${serial}.` }))
      }
      const adjusted = adjustOrientationForNaturalLandscape(requested, size.width > size.height)
      if (isEmulatorSerial(serial)) {
        yield* adbShell(adbPath, serial, ['settings', 'put', 'system', 'accelerometer_rotation', '1'], COMMAND_TIMEOUT_MS)
        yield* adbShell(adbPath, serial, ['cmd', 'window', 'user-rotation', 'free'], COMMAND_TIMEOUT_MS)
        yield* adbConsole(adbPath, serial, ['sensor', 'set', 'acceleration', gravityForOrientation(adjusted)], COMMAND_TIMEOUT_MS)
        return
      }
      yield* adbShell(adbPath, serial, ['cmd', 'window', 'user-rotation', 'lock', String(lockRotationForOrientation(adjusted))], COMMAND_TIMEOUT_MS)
    })

  const setFoldPosture = (adbPath: string, deviceId: DeviceId, posture: 'closed' | 'open'): Effect.Effect<void, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const serial = String(deviceId)
      if (!isEmulatorSerial(serial)) {
        return yield* Effect.fail(new DeviceActionUnavailable({ message: 'Selected device does not support folding.' }))
      }
      const sensor = yield* readFoldSensor(adbPath, deviceId)
      if (!sensor.readable) {
        return yield* Effect.fail(new DeviceOperationFailed({ message: `Could not read the fold state of ${serial}: ${sensor.message}` }))
      }
      if (!sensor.supported) {
        return yield* Effect.fail(new DeviceActionUnavailable({ message: 'Selected emulator does not support folding.' }))
      }
      yield* adbConsole(adbPath, serial, [posture === 'closed' ? 'fold' : 'unfold'], COMMAND_TIMEOUT_MS)
      const deadline = (yield* Clock.currentTimeMillis) + FOLD_CONFIRM_TIMEOUT_MS
      while (true) {
        const status = yield* readFoldStatus(adbPath, deviceId)
        if (status.posture === posture) {
          return
        }
        if ((yield* Clock.currentTimeMillis) >= deadline) {
          return yield* Effect.fail(new DeviceOperationFailed({ message: `Emulator did not confirm ${posture} posture.` }))
        }
        yield* Effect.sleep(Duration.millis(FOLD_POLL_MS))
      }
    })

  const action = (deviceId: DeviceId, actionValue: DeviceAction): Effect.Effect<DeviceDetail, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      if (!actionSupportedOn('android', actionValue)) {
        return yield* androidActionForbidden(actionValue)
      }
      const sdk = yield* requireSdk()
      const adbPath = sdk.adbPath
      const serial = String(deviceId)
      yield* Match.valueTags(actionValue, {
        setAppearance: actionValue => adbShell(adbPath, serial, ['cmd', 'uimode', 'night', actionValue.value === 'dark' ? 'yes' : 'no'], COMMAND_TIMEOUT_MS),
        setTextSize: actionValue =>
          adbShell(adbPath, serial, ['settings', 'put', 'system', 'font_scale', textSizeScale(actionValue.value)], COMMAND_TIMEOUT_MS),
        setToggle: actionValue =>
          Effect.gen(function* () {
            if (actionValue.setting === 'reduceMotion') {
              const scale = actionValue.value ? '0' : '1'
              for (const key of ['animator_duration_scale', 'transition_animation_scale', 'window_animation_scale']) {
                yield* adbShell(adbPath, serial, ['settings', 'put', 'global', key, scale], COMMAND_TIMEOUT_MS)
              }
              return
            }
            if (actionValue.setting === 'networkEnabled') {
              const command = actionValue.value ? 'enable' : 'disable'
              yield* adbShell(adbPath, serial, ['svc', 'wifi', command], COMMAND_TIMEOUT_MS)
              yield* adbShell(adbPath, serial, ['svc', 'data', command], COMMAND_TIMEOUT_MS)
              return
            }
            return yield* androidActionForbidden(actionValue)
          }),
        setOrientation: actionValue => applyOrientation(adbPath, deviceId, actionValue.value),
        setLocation: actionValue =>
          adbConsole(adbPath, serial, ['geo', 'fix', String(actionValue.longitude), String(actionValue.latitude)], COMMAND_TIMEOUT_MS),
        clearLocation: () => Effect.void,
        setPermission: actionValue =>
          Effect.gen(function* () {
            const permissions = permissionGroups[actionValue.permission]
            if (permissions === undefined) {
              return yield* androidActionForbidden(actionValue)
            }
            const command = actionValue.decision === 'grant' ? 'grant' : 'revoke'
            let successes = 0
            let lastFailure = ''
            for (const permission of permissions) {
              const outcome = yield* Effect.result(adbShell(adbPath, serial, ['pm', command, actionValue.appId, permission], COMMAND_TIMEOUT_MS))
              if (outcome._tag === 'Success') {
                successes += 1
              } else {
                lastFailure = outcome.failure.message
              }
            }
            if (successes === 0) {
              return yield* Effect.fail(
                new DeviceOperationFailed({
                  message: `Could not ${command} ${actionValue.permission} for ${actionValue.appId}.${lastFailure === '' ? '' : ` ${lastFailure}`}`,
                }),
              )
            }
          }),
        openUrl: actionValue =>
          Effect.gen(function* () {
            const output = yield* adbShell(adbPath, serial, ['am', 'start', '-a', 'android.intent.action.VIEW', '-d', actionValue.url], COMMAND_TIMEOUT_MS)
            const errorLine = amStartErrorLine(output)
            if (errorLine !== null) {
              return yield* Effect.fail(new DeviceOperationFailed({ message: `Device openUrl failed: ${errorLine}` }))
            }
          }),
        launchApp: actionValue =>
          Effect.gen(function* () {
            const output = yield* adbShell(
              adbPath,
              serial,
              ['monkey', '-p', actionValue.appId, '-c', 'android.intent.category.LAUNCHER', '1'],
              COMMAND_TIMEOUT_MS,
            )
            const errorLine = monkeyErrorLine(output)
            if (errorLine !== null) {
              return yield* Effect.fail(new DeviceOperationFailed({ message: `Device launchApp failed: ${errorLine}` }))
            }
          }),
        terminateApp: actionValue => adbShell(adbPath, serial, ['am', 'force-stop', actionValue.appId], COMMAND_TIMEOUT_MS),
        setFoldPosture: actionValue => setFoldPosture(adbPath, deviceId, actionValue.posture),
        setLiquidGlass: () => androidActionForbidden(actionValue),
        setColorFilter: () => androidActionForbidden(actionValue),
        sendPush: () => androidActionForbidden(actionValue),
        shake: () => androidActionForbidden(actionValue),
        setDuoFoldShape: () => androidActionForbidden(actionValue),
        setDuoStance: () => androidActionForbidden(actionValue),
      })
      return yield* detail(deviceId)
    })

  const screenshot = (deviceId: DeviceId): Effect.Effect<Uint8Array, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      const sdk = yield* requireSdk()
      const serial = String(deviceId)
      const result = yield* runner.run(sdk.adbPath, ['-s', serial, 'exec-out', 'screencap', '-p'], {
        timeoutMs: SCREENSHOT_TIMEOUT_MS,
        maxOutputBytes: 64 * 1024 * 1024,
      })
      if (result.exitCode !== 0 || result.signal !== null) {
        const detailText = result.stderr.trim() || (result.signal !== null ? `stopped by ${result.signal}` : `exit code ${result.exitCode ?? 'unknown'}`)
        return yield* Effect.fail(new DeviceOperationFailed({ message: `Could not take a screenshot of ${serial}: ${detailText}` }))
      }
      const start = findPngStart(result.stdout)
      const bytes = start < 0 ? result.stdout : result.stdout.slice(start)
      if (parsePng(bytes) === null) {
        return yield* Effect.fail(new DeviceOperationFailed({ message: `The screenshot of ${serial} is not a complete PNG.` }))
      }

      return bytes
    })

  const foregroundApp = (deviceId: DeviceId): Stream.Stream<DeviceForegroundApp, DeviceCockpitOperationError> =>
    Stream.callback<DeviceForegroundApp, DeviceCockpitOperationError>(queue =>
      Effect.gen(function* () {
        const sdk = yield* requireSdk()
        const adbPath = sdk.adbPath
        const serial = String(deviceId)
        const poll = Effect.gen(function* () {
          let previous: string | null | undefined = undefined
          while (true) {
            const raw = yield* adbShellOptional(adbPath, serial, ['dumpsys', 'window'], DETAIL_COMMAND_TIMEOUT_MS)
            const appId = raw === null ? null : parseForegroundPackage(raw)
            if (previous === undefined || appId !== previous) {
              previous = appId
              yield* Queue.offer(queue, { appId }).pipe(Effect.ignore)
            }
            yield* Effect.sleep(Duration.millis(FOREGROUND_POLL_MS))
          }
        })
        const fiber = yield* Effect.forkScoped(poll)
        yield* Effect.addFinalizer(() => Fiber.interrupt(fiber).pipe(Effect.ignore))
      }),
    )

  const liveFrames = (request: PlatformLiveRequest): Stream.Stream<LiveFrame, DeviceCockpitOperationError> =>
    Stream.callback<LiveFrame, DeviceCockpitOperationError>(queue =>
      Effect.gen(function* () {
        yield* requireSdk()
        const serial = String(request.deviceId)
        const physical = !isEmulatorSerial(serial)
        if (physical) {
          yield* requirePhoneHelper(tools, 'live view')
        }
        if (request.media !== 'h264') {
          return yield* Effect.fail(new DeviceOperationFailed({ message: 'Android live view uses H.264 video; JPEG is not available for Android devices.' }))
        }
        const runtime = yield* ensureRuntime(request.deviceId)
        const viewer: LiveViewerRecord = { viewerId: request.viewerId, queue, socket: null, ended: false }
        yield* addViewer(request.deviceId, runtime, viewer)
        yield* Effect.addFinalizer(() => removeViewer(runtime, viewer))
        const apiResponse = yield* callHub(hub, { method: 'GET', path: `/vendor/serve-emu/api?device=${encodeURIComponent(serial)}` }, LIVE_API_TIMEOUT_MS)
        const apiBody = decodeJsonBytes(apiResponse.body)
        if (apiResponse.status < 200 || apiResponse.status >= 300 || !isJsonObject(apiBody) || !isJsonObject(apiBody['size'])) {
          const detailText = hubErrorText(apiBody)
          return yield* Effect.fail(
            new DeviceOperationFailed({
              message: `The Android stream of ${serial} is not ready.${detailText === '' ? ` HTTP ${apiResponse.status}.` : ` ${detailText}`}`,
            }),
          )
        }
        const rawWidth = apiBody['size']['width']
        const rawHeight = apiBody['size']['height']
        if (typeof rawWidth !== 'number' || typeof rawHeight !== 'number' || rawWidth <= 0 || rawHeight <= 0) {
          return yield* Effect.fail(new DeviceOperationFailed({ message: `The Android stream of ${serial} did not report its screen size.` }))
        }
        const initialWidth = Math.trunc(rawWidth)
        const initialHeight = Math.trunc(rawHeight)
        const socket = yield* hub.openSocket({
          path: `/vendor/serve-emu/ws?device=${encodeURIComponent(serial)}&video=1&frame-meta=1`,
        })
        viewer.socket = socket
        yield* Effect.addFinalizer(() => {
          if (viewer.socket === socket) {
            viewer.socket = null
            return socket.close.pipe(Effect.ignore)
          }
          return Effect.void
        })
        const consume = Effect.gen(function* () {
          let screenKey: string | null = null
          const emitScreen = (width: number, height: number): Effect.Effect<void> =>
            Effect.gen(function* () {
              if (width <= 0 || height <= 0 || viewer.ended) {
                return
              }
              const orientation = orientationFromDimensions(width, height)
              const key = `${width}x${height}:${orientation}`
              if (screenKey === key) {
                return
              }
              screenKey = key
              const timestamp = yield* nowMicros
              const screen: LiveScreenInfo = {
                width,
                height,
                orientation,
                quarterTurns: 0,
                inputAvailable: true,
                inputUnavailableReason: null,
              }
              yield* pushLiveFrame(viewer, { _tag: 'screen', flags: 0, timestamp, screen })
            })
          yield* emitScreen(initialWidth, initialHeight)
          let codec: string | null = null
          const handleMessage = (message: Uint8Array | string): Effect.Effect<void, DeviceCockpitOperationError> =>
            Effect.gen(function* () {
              if (viewer.ended) {
                return
              }
              if (typeof message === 'string') {
                const parsed = parseJsonLine(message)
                if (isJsonObject(parsed) && parsed['type'] === 'video-session' && isJsonObject(parsed['size'])) {
                  const width = parsed['size']['width']
                  const height = parsed['size']['height']
                  if (typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0) {
                    yield* emitScreen(Math.trunc(width), Math.trunc(height))
                  }
                }
                return
              }
              const frame = parseSemuFrame(message)
              if (frame.data.length + 10 > LIVE_FRAME_MAX_BYTES) {
                return yield* Effect.fail(
                  new DeviceOperationFailed({
                    message: `A live video frame is ${frame.data.length} bytes, over the ${LIVE_FRAME_MAX_BYTES} byte limit.`,
                  }),
                )
              }
              let keyframe: boolean
              let scannedCodec: string | null = null
              if (frame.hasHeader) {
                keyframe = frame.keyframe
                if (keyframe) {
                  scannedCodec = scanAnnexB(frame.data).codec
                }
              } else {
                const scanned = scanAnnexB(frame.data)
                keyframe = scanned.hasIdr
                scannedCodec = scanned.codec
              }
              if (scannedCodec !== null && scannedCodec !== codec) {
                codec = scannedCodec
                const timestamp = frame.timestamp ?? (yield* nowMicros)
                const pushed = yield* pushLiveFrame(viewer, { _tag: 'decoder', flags: 0, timestamp, decoder: { codec } })
                if (!pushed) {
                  return
                }
              }
              const timestamp = frame.timestamp ?? (yield* nowMicros)
              yield* pushLiveFrame(viewer, {
                _tag: keyframe ? 'key' : 'delta',
                flags: frame.hasHeader ? frame.flags : keyframe ? 1 : 0,
                timestamp,
                payload: frame.data,
              })
            })
          yield* socket.messages.pipe(
            Stream.runForEach(handleMessage),
            // oxlint-disable-next-line effect-antislop/no-silent-error-swallow -- the socket end is reported by endViewerRecord below
            Effect.catch(() => Effect.void),
          )
          if (!viewer.ended) {
            yield* endViewerRecord(viewer, END_REASON_STREAM_FAILED, false)
          }
        })
        const fiber = yield* Effect.forkScoped(consume)
        yield* Effect.addFinalizer(() => Fiber.interrupt(fiber).pipe(Effect.ignore))
      }),
    )

  const input = (deviceId: DeviceId, events: ReadonlyArray<LiveInputEvent>): Effect.Effect<void, DeviceCockpitOperationError> =>
    Effect.gen(function* () {
      if (events.length === 0) {
        return
      }
      const sdk = yield* requireSdk()
      const adbPath = sdk.adbPath
      const serial = String(deviceId)
      const translation = translateAndroidInputEvents(events)
      const runtime = yield* ensureRuntime(deviceId)
      yield* runtime.inputLock.withPermit(
        Effect.gen(function* () {
          const failureMessages: Array<string> = []
          let gestureLost = yield* Ref.get(runtime.gestureLost)
          const messagesToSend: Array<AndroidInputMessage> = []
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- input messages are applied in order because each one changes the gesture state
          for (const message of translation.messages) {
            if (message.kind === 'pointer' && message.action === 'down') {
              if (gestureLost) {
                gestureLost = false
                yield* Ref.set(runtime.gestureLost, false)
              }
              messagesToSend.push(message)
              continue
            }
            if (gestureLost && message.kind === 'pointer' && message.action === 'move') {
              failureMessages.push('The Android input connection dropped; the current gesture was lost. Start a new touch.')
              continue
            }
            if (gestureLost && message.kind === 'pointer' && message.action === 'up') {
              failureMessages.push('The Android input connection dropped; the current gesture was lost. Start a new touch.')
              gestureLost = false
              yield* Ref.set(runtime.gestureLost, false)
              continue
            }
            messagesToSend.push(message)
          }
          if (messagesToSend.length > 0) {
            if (!isEmulatorSerial(serial)) {
              yield* requirePhoneHelper(tools, 'input')
            }
            yield* cancelInputIdle(runtime)
            let keptRefusal: string | null = null
            const existing = yield* Ref.get(runtime.inputLink)
            if (existing !== null) {
              const pending = yield* drainInputResponses(existing.responses)
              const pendingRefusal = pending.find(response => response._tag === 'refused')
              if (pendingRefusal !== undefined) {
                keptRefusal = pendingRefusal.error
              }
              if (pending.some(response => response._tag === 'dropped')) {
                yield* closeInputLinkUnlocked(runtime)
              }
            }
            const link = yield* ensureInputLinkUnlocked(deviceId, runtime)
            let activeBefore = yield* Ref.get(runtime.gestureActive)
            let prepared = prepareInputSends(messagesToSend, activeBefore)
            yield* sendInputSends(link, prepared.sends)
            let outcome = yield* waitForInputAcks(link, prepared.waited)
            if (outcome._tag === 'refused' && outcome.send.pointerAction === 'down' && isPointerAlreadyDown(outcome.error)) {
              yield* closeInputLinkUnlocked(runtime)
              const retryLink = yield* ensureInputLinkUnlocked(deviceId, runtime)
              prepared = prepareInputSends(messagesToSend.slice(outcome.send.sendIndex), false)
              activeBefore = false
              yield* sendInputSends(retryLink, prepared.sends)
              outcome = yield* waitForInputAcks(retryLink, prepared.waited)
            }
            if (outcome._tag === 'ok') {
              yield* Ref.set(runtime.gestureActive, prepared.activeAfter)
            } else if (outcome._tag === 'refused') {
              yield* Ref.set(runtime.gestureActive, activeAfterCompleted(prepared.waited, activeBefore, outcome.completed))
              failureMessages.push(`Android input failed: ${outcome.error}`)
            } else {
              const activeAtFailure = activeAfterCompleted(prepared.waited, activeBefore, outcome.completed)
              const gestureInProgress = activeAtFailure || outcome.send.pointerAction === 'down'
              yield* closeInputLinkUnlocked(runtime)
              if (gestureInProgress) {
                yield* Ref.set(runtime.gestureLost, true)
              }
              failureMessages.push(
                outcome._tag === 'timeout'
                  ? 'The device did not answer the Android input in time.'
                  : gestureInProgress
                    ? 'The Android input connection dropped; the current gesture was lost. Start a new touch.'
                    : 'The Android input connection dropped.',
              )
            }
            if (keptRefusal !== null) {
              failureMessages.push(`Android input failed: ${keptRefusal}`)
            }
          }
          if (translation.rotate) {
            const rotated = yield* Effect.result(
              Effect.gen(function* () {
                const current = yield* readObservedOrientation(adbPath, deviceId)
                yield* applyOrientation(adbPath, deviceId, nextAndroidOrientation(current ?? 'portrait'))
              }),
            )
            if (rotated._tag === 'Failure') {
              if (failureMessages.length === 0) {
                return yield* Effect.fail(rotated.failure)
              }
              failureMessages.push(rotated.failure.message)
            }
          }
          if (failureMessages.length > 0) {
            return yield* Effect.fail(new DeviceOperationFailed({ message: [...new Set(failureMessages)].join(' ') }))
          }
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              const viewers = yield* Ref.get(runtime.viewers)
              const link = yield* Ref.get(runtime.inputLink)
              if (viewers.length === 0 && link !== null) {
                yield* scheduleInputIdle(runtime)
              }
            }),
          ),
        ),
      )
    })

  const availability: Effect.Effect<PlatformSupport, DeviceCockpitOperationError> = Effect.gen(function* () {
    const sdk = yield* sdkNow()
    if (!sdk.available) {
      return { available: false, reason: sdk.reason, listIncomplete: false }
    }
    if (!sdk.hasEmulator) {
      return { available: true, reason: missingAndroidEmulatorMessage(sdk.root ?? 'the Android SDK'), listIncomplete: false }
    }
    const ffmpeg = yield* Effect.result(ensureEmulatorVideo())

    return {
      available: true,
      reason: ffmpeg._tag === 'Failure' ? ffmpeg.failure.message : null,
      listIncomplete: false,
    }
  })

  const service: DevicePlatformShape = {
    platform: 'android',
    availability,
    list,
    start,
    shutDown,
    detail,
    action,
    screenshot,
    accessibility: deviceId => accessibilityFor(hub, tools, deviceId),
    eventLog: () => Stream.empty,
    foregroundApp,
    liveFrames,
    input,
  }
  return { platform: service, stopAll }
})

export const makeDevicePlatformAndroid = (
  hub: DeviceHubShape,
  tools: Pick<DeviceToolsShape, 'entryPath'>,
  options: AndroidPlatformOptions = {},
): Effect.Effect<DevicePlatformShape, never, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem> =>
  Effect.map(buildAndroidPlatform(hub, tools, options), built => built.platform)

export const layerDevicePlatformAndroid = Layer.effect(
  DevicePlatformAndroid,
  Effect.gen(function* () {
    const hub = yield* DeviceHub
    const tools = yield* DeviceTools
    const built = yield* buildAndroidPlatform(hub, tools)
    yield* Effect.addFinalizer(built.stopAll)

    return built.platform
  }),
)
