import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from '../support/node-sync.ts'
import { tmpdir } from '../support/node-sync.ts'
import { basename, join } from '../support/node-sync.ts'
import { describe, expect, it } from '@effect/vitest'
import { Context, Deferred, Duration, Effect, Fiber, FileSystem, Layer, Ref, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { Host } from '@notrecode/host'
import type { LiveFrame } from '../../src/domain/device-live.ts'
import { TestClock } from 'effect/testing'
import { DeviceHub } from '../../src/server/device-hub.ts'
import { DeviceTools } from '../../src/server/device-tools.ts'
import { DevicePlatformAndroid } from '../../src/server/device-platform.ts'
import type { DevicePlatformShape } from '../../src/server/device-platform.ts'
import {
  ANDROID_EMULATOR_FFMPEG_NO_LIBX264_MESSAGE,
  ANDROID_EMULATOR_FFMPEG_NOT_FOUND_MESSAGE,
  ANDROID_EMULATOR_TOO_OLD_MESSAGE,
  missingAndroidEmulatorMessage,
  missingPlatformToolsMessage,
} from '../../src/server/android-sdk.ts'
import { layerDevicePlatformAndroid, makeDevicePlatformAndroid, shellQuote } from '../../src/server/device-platform-android.ts'
import type { AndroidPlatformOptions } from '../../src/server/device-platform-android.ts'
import type { CommandRunner } from '../../src/server/command-runner.ts'
import { DeviceOperationFailed } from '../../src/domain/device-errors.ts'
import { parsePng } from '../../src/server/png.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'
import { FAKE_ANDROID_AVD, FAKE_ANDROID_PHONE_SERIAL, FAKE_ANDROID_SERIAL, createAndroidLoopbackHub, startFakeAndroidHub } from '../support/fake-android-hub.ts'
import type { FakeAndroidHub, FakeAndroidHubOptions } from '../support/fake-android-hub.ts'
import { makeFakeDeviceTools } from '../support/fake-device-tools.ts'
import { nodeServicesLayer } from '../support/node-platform.ts'

const screenshotPng = new Uint8Array(readFileSync(new URL('../support/fixtures/screenshot.png', import.meta.url)))
const SERIAL = asDeviceId(FAKE_ANDROID_SERIAL)
const PHONE = asDeviceId(FAKE_ANDROID_PHONE_SERIAL)
const STOPPED_AVD = asDeviceId('Stopped AVD')

interface CommandRule {
  readonly match: ReadonlyArray<string>
  readonly stdout?: string
  readonly stdoutBase64?: string
  readonly stdoutSteps?: ReadonlyArray<string>
  readonly stderr?: string
  readonly exitCode?: number
  readonly exitCodeSteps?: ReadonlyArray<number>
}

interface CommandLog {
  readonly command: string
  readonly args: ReadonlyArray<string>
}

const defaultFfmpegRule: CommandRule = {
  match: ['-hide_banner', '-encoders'],
  stdout: ' V....D libx264              H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10\n',
}

const SHELL_ESCAPED_APOSTROPHE = String.raw`'\''`
const apostropheEscape = JSON.stringify(SHELL_ESCAPED_APOSTROPHE)

const scriptSource = (logPath: string, behaviorPath: string): string =>
  `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const unquote = value => {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).split(${apostropheEscape}).join("'")
  }
  return value
}
const normalized = args.map(unquote)
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ command: path.basename(process.argv[1] || ''), args }) + '\\n')
const behavior = JSON.parse(fs.readFileSync(${JSON.stringify(behaviorPath)}, 'utf8'))
const rules = behavior.rules || []
const ruleIndex = rules.findIndex(rule => rule.match.every((value, index) => normalized[index] === value))
if (ruleIndex < 0) {
  process.stderr.write('no rule for ' + JSON.stringify(normalized))
  process.exit(90)
}
const rule = rules[ruleIndex]
let count = 0
if (rule.stdoutSteps || rule.stderrSteps || rule.exitCodeSteps) {
  const statePath = ${JSON.stringify(behaviorPath)} + '.state.json'
  let state = {}
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')) } catch {}
  const key = String(ruleIndex)
  count = state[key] || 0
  state[key] = count + 1
  fs.writeFileSync(statePath, JSON.stringify(state))
}
const step = steps => steps[Math.min(count, steps.length - 1)]
if (rule.stdoutSteps) {
  process.stdout.write(step(rule.stdoutSteps))
} else if (rule.stdoutBase64 !== undefined) {
  process.stdout.write(Buffer.from(rule.stdoutBase64, 'base64'))
} else if (rule.stdout !== undefined) {
  process.stdout.write(rule.stdout)
}
if (rule.stderrSteps) {
  process.stderr.write(step(rule.stderrSteps))
} else if (rule.stderr !== undefined) {
  process.stderr.write(rule.stderr)
}
process.exitCode = rule.exitCodeSteps ? step(rule.exitCodeSteps) : (rule.exitCode ?? 0)
`

const writeExecutable = (path: string, content: string): void => {
  writeFileSync(path, content, { mode: 0o755 })
  chmodSync(path, 0o755)
}

const unquoteArg = (value: string): string => {
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).split(SHELL_ESCAPED_APOSTROPHE).join("'")
  }
  return value
}

const CommandLogSchema = Schema.Struct({
  command: Schema.String,
  args: Schema.Array(Schema.String),
})

const decodeCommandLog = Schema.decodeUnknownSync(Schema.fromJsonString(CommandLogSchema))

const parseCommands = (logPath: string): ReadonlyArray<CommandLog> => {
  const text = readFileSync(logPath, 'utf8')
  return text
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => decodeCommandLog(line))
}

const stepValue = <A>(steps: ReadonlyArray<A> | undefined, count: number, fallback: A): A =>
  steps === undefined ? fallback : (steps[Math.min(count, steps.length - 1)] ?? fallback)

interface ScenarioContext {
  readonly hub: FakeAndroidHub
  readonly platform: DevicePlatformShape
  readonly tempDir: string
  readonly sdkDir: string
  readonly binDir: string
  readonly logPath: string
  readonly behaviorPath: string
  readonly setRules: (rules: ReadonlyArray<CommandRule>, ffmpegRule?: CommandRule | null) => void
  readonly setHelperAvailable: (available: boolean) => void
  readonly commands: () => ReadonlyArray<CommandLog>
}

interface ScenarioOptions {
  readonly hub?: FakeAndroidHubOptions
  readonly sdk?: { readonly adb?: boolean; readonly emulator?: boolean; readonly ffmpeg?: boolean }
  readonly fastRunner?: boolean
  readonly platform?: NodeJS.Platform
}

const scenario = <A>(
  options: ScenarioOptions,
  run: (context: ScenarioContext) => Effect.Effect<A, unknown, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>,
): Effect.Effect<A, unknown, never> =>
  Effect.scoped(
    Effect.gen(function* () {
      const hub = yield* Effect.acquireRelease(
        Effect.promise(() => startFakeAndroidHub(options.hub)),
        instance => Effect.promise(() => instance.close()),
      )
      const tempDir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'android-platform-test-'))),
        dir => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      )
      const sdkDir = join(tempDir, 'sdk')
      const binDir = join(tempDir, 'bin')
      const homeDir = join(tempDir, 'home')
      const logPath = join(tempDir, 'commands.jsonl')
      const behaviorPath = join(tempDir, 'behavior.json')
      yield* Effect.sync(() => {
        mkdirSync(join(sdkDir, 'platform-tools'), { recursive: true })
        mkdirSync(join(sdkDir, 'emulator'), { recursive: true })
        mkdirSync(binDir, { recursive: true })
        mkdirSync(homeDir, { recursive: true })
        const suffix = options.platform === 'win32' ? '.exe' : ''
        const script = scriptSource(logPath, behaviorPath)
        if (options.sdk?.adb !== false) {
          writeExecutable(join(sdkDir, 'platform-tools', `adb${suffix}`), script)
        }
        if (options.sdk?.emulator !== false) {
          writeExecutable(join(sdkDir, 'emulator', `emulator${suffix}`), script)
        }
        if (options.sdk?.ffmpeg !== false) {
          writeExecutable(join(binDir, `ffmpeg${suffix}`), script)
        }
        writeFileSync(logPath, '')
        writeFileSync(behaviorPath, JSON.stringify({ rules: [] }))
      })
      let helperAvailable = false
      let currentRules: ReadonlyArray<CommandRule> = []
      const fastCounters = new Map<number, number>()
      const fastRunner: CommandRunner = {
        run: (command, args) =>
          Effect.sync(() => {
            appendFileSync(logPath, `${JSON.stringify({ command: basename(command), args })}\n`)
            const normalized = args.map(unquoteArg)
            const ruleIndex = currentRules.findIndex(rule => rule.match.every((value, index) => normalized[index] === value))
            if (ruleIndex < 0) {
              return {
                stdout: new Uint8Array(),
                stderr: `no rule for ${JSON.stringify(normalized)}`,
                exitCode: 90,
                signal: null,
              }
            }
            const rule = currentRules[ruleIndex]
            const usesSteps = rule?.stdoutSteps !== undefined || rule?.exitCodeSteps !== undefined
            const count = usesSteps ? (fastCounters.get(ruleIndex) ?? 0) : 0
            if (usesSteps) {
              fastCounters.set(ruleIndex, count + 1)
            }
            const stdoutText = stepValue(rule?.stdoutSteps, count, rule?.stdout)
            const stdout =
              stdoutText !== undefined
                ? new Uint8Array(Buffer.from(stdoutText, 'utf8'))
                : rule?.stdoutBase64 !== undefined
                  ? new Uint8Array(Buffer.from(rule.stdoutBase64, 'base64'))
                  : new Uint8Array()
            return {
              stdout,
              stderr: rule?.stderr ?? '',
              exitCode: stepValue(rule?.exitCodeSteps, count, rule?.exitCode ?? 0),
              signal: null,
            }
          }),
      }
      const tools = {
        entryPath: (tool: 'androidPhoneHelper' | 'hub' | 'agent') =>
          Effect.succeed(tool === 'androidPhoneHelper' && helperAvailable ? join(tempDir, 'helper', 'scrcpy-server-v4.0') : null),
      }
      const env =
        options.platform === 'win32'
          ? { PATH: binDir, HOME: homeDir, ANDROID_HOME: sdkDir, SERVE_EMU_FFMPEG: join(binDir, 'ffmpeg.exe') }
          : { PATH: binDir, HOME: homeDir, ANDROID_HOME: sdkDir }
      const basePlatformOptions: AndroidPlatformOptions = {
        platform: options.platform ?? 'darwin',
        env,
        homeDir,
        extraBinaryDirs: [],
        ...(options.platform === 'win32' ? { exists: (candidate: string) => candidate.endsWith('adb.exe') || candidate.endsWith('emulator.exe') } : null),
      }
      const platformOptions: AndroidPlatformOptions = options.fastRunner === true ? { ...basePlatformOptions, runner: fastRunner } : basePlatformOptions
      const platform = yield* makeDevicePlatformAndroid(createAndroidLoopbackHub(hub.baseUrl), tools, platformOptions)
      const setRules = (rules: ReadonlyArray<CommandRule>, ffmpegRule: CommandRule | null = defaultFfmpegRule): void => {
        currentRules = [...rules, ...(ffmpegRule === null ? [] : [ffmpegRule])]
        fastCounters.clear()
        writeFileSync(behaviorPath, JSON.stringify({ rules: currentRules }))
        rmSync(`${behaviorPath}.state.json`, { force: true })
      }
      setRules([])
      const result = yield* run({
        hub,
        platform,
        tempDir,
        sdkDir,
        binDir,
        logPath,
        behaviorPath,
        setRules,
        setHelperAvailable: available => {
          helperAvailable = available
        },
        commands: () => parseCommands(logPath),
      })

      expect(hub.violations).toEqual([])
      return result
    }),
  ).pipe(Effect.provide(nodeServicesLayer))

const sleepLoop = Effect.promise(
  () =>
    new Promise<void>(resolve => {
      setImmediate(resolve)
    }),
)

const waitUntil = (condition: () => boolean): Effect.Effect<void> =>
  Effect.promise(async () => {
    while (!condition()) {
      await new Promise<void>(resolve => {
        setImmediate(resolve)
      })
    }
  })

const drive = <A, E>(effect: Effect.Effect<A, E>, steps = 80, stepMs = 500): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect)
    for (let index = 0; index < steps; index += 1) {
      yield* sleepLoop
      if (fiber.pollUnsafe() !== undefined) {
        break
      }
      yield* TestClock.adjust(Duration.millis(stepMs))
    }
    return yield* Fiber.join(fiber)
  })

const driveStream = <A, E>(stream: Stream.Stream<A, E>, count: number, steps = 80, stepMs = 500): Effect.Effect<ReadonlyArray<A>, E> =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Stream.runCollect(Stream.take(stream, count)))
    for (let index = 0; index < steps && fiber.pollUnsafe() === undefined; index += 1) {
      yield* sleepLoop
      if (fiber.pollUnsafe() !== undefined) {
        break
      }
      yield* TestClock.adjust(Duration.millis(stepMs))
    }

    return Array.from(yield* Fiber.join(fiber))
  })

const shell = (serial: string, ...tokens: ReadonlyArray<string>): ReadonlyArray<string> => ['-s', serial, 'shell', ...tokens]

const norm = (args: ReadonlyArray<string>): ReadonlyArray<string> => args.map(unquoteArg)

const semuFrame = (data: Uint8Array, options: { readonly keyframe: boolean; readonly timestamp: number }): Uint8Array => {
  const out = new Uint8Array(16 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x53_45_4d_55, false)
  out[4] = 1
  out[5] = options.keyframe ? 1 : 0
  view.setBigUint64(8, BigInt(options.timestamp), false)
  out.set(data, 16)
  return out
}

const sps = Uint8Array.of(0, 0, 0, 1, 0x67, 0x42, 0xc0, 0x1f)
const pps = Uint8Array.of(0, 0, 0, 1, 0x68, 0xce)
const idr = Uint8Array.of(0, 0, 0, 1, 0x65, 0x88, 0x84)
const deltaNal = Uint8Array.of(0, 0, 1, 0x41, 0x9a, 0x20)
const keyData = new Uint8Array(sps.length + pps.length + idr.length)
keyData.set(sps, 0)
keyData.set(pps, sps.length)
keyData.set(idr, sps.length + pps.length)

const baseCommands = (): ReadonlyArray<CommandRule> => [
  { match: shell(String(SERIAL), 'cmd', 'uimode', 'night'), stdout: 'Night mode: yes\n' },
  { match: shell(String(SERIAL), 'settings', 'get', 'system', 'font_scale'), stdout: '0.85\n' },
  { match: shell(String(SERIAL), 'settings', 'get', 'global', 'animator_duration_scale'), stdout: '0\n' },
  { match: shell(String(SERIAL), 'settings', 'get', 'global', 'wifi_on'), stdout: '1\n' },
  { match: shell(String(SERIAL), 'wm', 'size'), stdout: 'Physical size: 1080x2400\n' },
  { match: shell(String(SERIAL), 'dumpsys', 'window', 'displays'), stdout: 'mCurrentRotation=ROTATION_0\n' },
  {
    match: shell(String(SERIAL), 'dumpsys', 'window'),
    stdout: 'mCurrentFocus=Window{123 u0 com.fake.app/com.fake.app.MainActivity}\n',
  },
  { match: ['-s', String(SERIAL), 'emu', 'sensor', 'get', 'hinge-angle0'], stdout: 'hinge-angle0 = 180\nOK\n' },
  { match: shell(String(SERIAL), 'cmd', 'device_state', 'base-state'), stdout: "Base state: name='OPENED'\n" },
]

describe('DevicePlatformAndroid', () => {
  it.effect('answers platform availability with actionable SDK reasons', () =>
    scenario({}, ({ platform, tempDir }) =>
      Effect.gen(function* () {
        expect(yield* platform.availability).toEqual({ available: true, reason: null, listIncomplete: false })
        const phoneOnly = join(tempDir, 'phone-only')
        mkdirSync(join(phoneOnly, 'platform-tools'), { recursive: true })
        writeFileSync(join(phoneOnly, 'platform-tools', 'adb'), '')
        const emulatorMissing = yield* makeDevicePlatformAndroid(
          createAndroidLoopbackHub('http://127.0.0.1:1'),
          { entryPath: () => Effect.succeed(null) },
          {
            platform: 'darwin',
            env: { PATH: '', ANDROID_HOME: phoneOnly },
            homeDir: join(tempDir, 'home'),
            extraBinaryDirs: [],
          },
        )
        expect(yield* emulatorMissing.availability).toEqual({
          available: true,
          reason: missingAndroidEmulatorMessage(phoneOnly),
          listIncomplete: false,
        })
        const emulatorOnly = join(tempDir, 'emulator-only')
        mkdirSync(join(emulatorOnly, 'emulator'), { recursive: true })
        writeFileSync(join(emulatorOnly, 'emulator', 'emulator'), '')
        const platformToolsMissing = yield* makeDevicePlatformAndroid(
          createAndroidLoopbackHub('http://127.0.0.1:1'),
          { entryPath: () => Effect.succeed(null) },
          {
            platform: 'darwin',
            env: { PATH: '', ANDROID_HOME: emulatorOnly },
            homeDir: join(tempDir, 'home'),
            extraBinaryDirs: [],
          },
        )
        expect(yield* platformToolsMissing.availability).toEqual({
          available: false,
          reason: missingPlatformToolsMessage(emulatorOnly),
          listIncomplete: false,
        })
        const missing = yield* makeDevicePlatformAndroid(
          createAndroidLoopbackHub('http://127.0.0.1:1'),
          { entryPath: () => Effect.succeed(null) },
          {
            platform: 'darwin',
            env: { PATH: '', ANDROID_HOME: join(tempDir, 'nowhere') },
            homeDir: join(tempDir, 'empty-home'),
            extraBinaryDirs: [],
          },
        )
        expect(yield* missing.availability).toEqual({
          available: false,
          reason: 'Android SDK was not found. Install it with Android Studio or set ANDROID_HOME to your SDK folder.',
          listIncomplete: false,
        })
      }),
    ),
  )

  it.effect('reports ffmpeg availability reasons before opening an emulator', () =>
    scenario({ sdk: { ffmpeg: false } }, ({ platform, setRules }) =>
      Effect.gen(function* () {
        setRules([], null)
        expect(yield* platform.availability).toEqual({
          available: true,
          reason: ANDROID_EMULATOR_FFMPEG_NOT_FOUND_MESSAGE,
          listIncomplete: false,
        })
      }),
    ),
  )

  it.effect('reports ffmpeg without libx264 as an availability reason', () =>
    scenario({}, ({ platform, setRules }) =>
      Effect.gen(function* () {
        setRules([], { match: ['-hide_banner', '-encoders'], stdout: ' V..... h263                 H.263\n' })
        expect(yield* platform.availability).toEqual({
          available: true,
          reason: ANDROID_EMULATOR_FFMPEG_NO_LIBX264_MESSAGE,
          listIncomplete: false,
        })
      }),
    ),
  )

  it.effect('lists hub devices, completes with adb fallback and stopped AVDs', () =>
    scenario(
      {
        hub: {
          emulators: [{ id: 'emulator-5554', name: 'Fake Pixel AVD', version: 'Android 15', booted: true, physical: false }],
          errors: [
            {
              id: 'e1',
              message: '[android-utils] Failed to run `avdmanager list avd`: Error: boom\n    at run (/tmp/fake.js:1:1)',
            },
          ],
        },
      },
      ({ platform, setRules, commands }) =>
        Effect.gen(function* () {
          setRules([
            {
              match: ['devices', '-l'],
              stdout: 'List of devices attached\nemulator-5554 device product:sdk\nPHONE-1 device product:x\nemulator-7777 device product:y\n',
            },
            {
              match: ['-s', 'PHONE-1', 'shell', 'getprop'],
              stdout: '[ro.product.manufacturer]: [FakeCo]\n[ro.product.model]: [Phone]\n[ro.build.version.release]: [14]\n',
            },
            { match: ['-s', 'emulator-7777', 'shell', 'getprop'], stdout: '[ro.kernel.qemu]: [1]\n[ro.build.version.release]: [15]\n' },
            { match: ['-s', 'emulator-7777', 'emu', 'avd', 'name'], stdout: 'Recovered AVD\nOK\n' },
            { match: ['-list-avds'], stdout: 'Fake Pixel AVD\nStopped AVD\nRecovered AVD\n' },
          ])
          const result = yield* platform.list
          expect(result.incomplete).toBe(false)
          expect(result.detail).toBeNull()
          expect(result.devices.map(device => String(device.id)).toSorted()).toEqual(['Stopped AVD', 'emulator-5554', 'emulator-7777', 'PHONE-1'].toSorted())
          expect(result.devices.find(device => String(device.id) === 'emulator-5554')).toMatchObject({
            name: 'Fake Pixel AVD',
            version: 'Android 15',
            booted: true,
            physical: false,
          })
          expect(result.devices.find(device => String(device.id) === 'PHONE-1')).toMatchObject({
            name: 'FakeCo Phone',
            version: 'Android 14.0',
            booted: true,
            physical: true,
          })
          expect(result.devices.find(device => String(device.id) === 'emulator-7777')).toMatchObject({
            name: 'Recovered AVD',
            version: 'Android 15.0',
            booted: true,
            physical: false,
          })
          expect(result.devices.find(device => String(device.id) === 'Stopped AVD')).toMatchObject({
            name: 'Stopped AVD',
            version: 'Android',
            booted: false,
            physical: false,
          })
          expect(commands().some(entry => entry.command === 'emulator' && norm(entry.args).join(' ') === '-list-avds')).toBe(true)
        }),
    ),
  )

  it.effect('skips emulator log lines from the AVD list and keeps names with spaces', () =>
    scenario(
      {
        hub: {
          emulators: [],
          errors: [{ id: 'e1', message: '[android-utils] Failed to run `avdmanager list avd`: Error: boom' }],
        },
      },
      ({ platform, setRules }) =>
        Effect.gen(function* () {
          setRules([
            { match: ['devices', '-l'], stdout: 'List of devices attached\n' },
            {
              match: ['-list-avds'],
              stdout: 'INFO    | Stderr[INFO]: something\nWARNING | Stderr[WARNING]: else\nERROR   | Stderr[ERROR]: failed\nReal AVD\nOld AVD Name\n',
            },
          ])
          const result = yield* platform.list
          expect(result.devices.map(device => String(device.id))).toEqual(['Real AVD', 'Old AVD Name'])
        }),
    ),
  )

  it.effect('keeps hub devices and marks the list incomplete when the AVD list or adb fallback fails', () =>
    scenario(
      {
        hub: {
          emulators: [{ id: 'emulator-5554', name: 'Fake Pixel AVD', version: 'Android 15', booted: true, physical: false }],
        },
      },
      ({ platform, hub, setRules }) =>
        Effect.gen(function* () {
          setRules([{ match: ['-list-avds'], exitCode: 7 }])
          const avdFailure = yield* platform.list
          expect(avdFailure.incomplete).toBe(true)
          expect(avdFailure.devices.map(device => String(device.id))).toEqual(['emulator-5554'])
          expect(avdFailure.detail).toBe('Could not list Android virtual devices (emulator -list-avds, exit code 7). Discovered devices remain available.')

          hub.setEmulators([])
          hub.setErrors([{ id: 'e1', message: '[android-utils] Failed to run `avdmanager list avd`: Error: boom' }])
          setRules([
            { match: ['devices', '-l'], exitCode: 1 },
            { match: ['-list-avds'], stdout: '' },
          ])
          const adbFailure = yield* platform.list
          expect(adbFailure.incomplete).toBe(true)
          expect(adbFailure.devices).toEqual([])
          expect(adbFailure.detail).toBe('Could not list Android devices (adb devices -l).')
        }),
    ),
  )

  it.effect('lists a connected phone through the hub fallback with Platform-Tools only', () =>
    scenario({ sdk: { emulator: false } }, ({ platform, hub, setRules }) =>
      Effect.gen(function* () {
        hub.setEmulators([])
        hub.setErrors([{ id: 'e1', message: '[android-utils] Failed to run `avdmanager list avd`: Error: missing' }])
        setRules([
          { match: ['devices', '-l'], stdout: 'List of devices attached\nPHONE-9 device product:x\n' },
          {
            match: ['-s', 'PHONE-9', 'shell', 'getprop'],
            stdout: '[ro.product.manufacturer]: [FakeCo]\n[ro.product.model]: [Phone]\n[ro.build.version.release]: [14]\n',
          },
        ])
        const result = yield* platform.list
        expect(result.incomplete).toBe(false)
        expect(result.detail).toBeNull()
        expect(result.devices).toEqual([
          {
            id: asDeviceId('PHONE-9'),
            platform: 'android',
            name: 'FakeCo Phone',
            version: 'Android 14.0',
            booted: true,
            physical: true,
          },
        ])
      }),
    ),
  )

  it.effect('marks the list incomplete only when a listing failed and ignores apple warnings', () =>
    scenario({}, ({ platform, hub, setRules }) =>
      Effect.gen(function* () {
        hub.setErrors([{ id: 'w1', message: 'Temporary warning\n    at frame (/opt/fake/app.js:2:2)' }])
        setRules([{ match: ['-list-avds'], stdout: '' }])
        const warned = yield* platform.list
        expect(warned.incomplete).toBe(false)
        expect(warned.detail).toBe('Temporary warning')
        expect(warned.devices.length).toBeGreaterThan(0)

        hub.setErrors([{ id: 'a1', message: '[apple-utils] Failed to run `xcrun simctl list`: ignored' }])
        const appleOnly = yield* platform.list
        expect(appleOnly.incomplete).toBe(false)
        expect(appleOnly.detail).toBeNull()

        hub.setErrors([{ id: 'f1', message: '[android-utils] Failed to list devices: boom' }])
        const failed = yield* platform.list
        expect(failed.incomplete).toBe(true)
        expect(failed.detail).toContain('[android-utils] Failed to list devices: boom')
      }),
    ),
  )

  it.effect('reports the 40 second hub timeout and keeps hub warnings short', () =>
    scenario({}, ({ platform, hub, setRules }) =>
      Effect.gen(function* () {
        hub.setListHang(true)
        const fiber = yield* Effect.forkChild(platform.list)
        yield* Effect.promise(() => hub.waitForRequest(request => request.method === 'GET' && request.path === '/api/devices'))
        yield* TestClock.adjust(Duration.millis(40_001))
        yield* sleepLoop
        const timedOut = yield* Fiber.join(fiber)
        expect(timedOut).toEqual({ devices: [], incomplete: true, detail: 'The device hub did not answer within 40 seconds.' })

        hub.setListHang(false)
        hub.setEmulators([])
        hub.setErrors([{ id: 'w1', message: 'Temporary warning\n    at frame (/opt/fake/app.js:2:2)' }])
        setRules([{ match: ['-list-avds'], stdout: '' }])
        const warned = yield* platform.list
        expect(warned.incomplete).toBe(false)
        expect(warned.detail).toBe('Temporary warning')
      }),
    ),
  )

  it.effect('gates emulators on ffmpeg but lets a phone open without it', () =>
    scenario({ sdk: { emulator: true, adb: true, ffmpeg: false } }, ({ platform, hub, setRules, commands }) =>
      Effect.gen(function* () {
        setRules([], null)
        const stopped = yield* Effect.flip(platform.start({ deviceId: STOPPED_AVD, name: 'Stopped AVD', booted: false }))
        expect(stopped).toBeInstanceOf(DeviceOperationFailed)
        expect(stopped.message).toContain('not found')
        expect(stopped.message).toContain('/opt/homebrew/bin')
        expect(stopped.message).not.toContain('missing')

        const bootedEmulator = yield* Effect.flip(platform.start({ deviceId: SERIAL, name: FAKE_ANDROID_AVD, booted: true }))
        expect(bootedEmulator.message).toContain('not found')
        expect(hub.requests).toEqual([])

        const phone = yield* platform.start({ deviceId: PHONE, name: 'Fake Phone', booted: true })
        expect(phone).toMatchObject({ id: FAKE_ANDROID_PHONE_SERIAL, platform: 'android', booted: true, physical: true })
        expect(hub.requests).toEqual([])
        expect(commands()).toEqual([])
      }),
    ),
  )

  it.effect('reports ffmpeg without libx264 separately before booting', () =>
    scenario({}, ({ platform, hub, setRules }) =>
      Effect.gen(function* () {
        setRules([], { match: ['-hide_banner', '-encoders'], stdout: ' V..... h263                 H.263\n' })
        const error = yield* Effect.flip(platform.start({ deviceId: STOPPED_AVD, name: 'Stopped AVD', booted: false }))
        expect(error.message).toContain('libx264')
        expect(error.message).not.toContain('not found')
        expect(hub.requests).toEqual([])
      }),
    ),
  )

  it.effect('boots a stopped AVD, waits for sys.boot_completed and warms the stream', () =>
    scenario({ hub: { deviceId: 'emulator-5556' }, fastRunner: true }, ({ platform, hub, setRules, commands }) =>
      Effect.gen(function* () {
        setRules([
          { match: ['devices', '-l'], stdout: 'List of devices attached\nemulator-5556 device\n' },
          {
            match: shell('emulator-5556', 'getprop', 'sys.boot_completed'),
            stdoutSteps: ['0\n', '1\n'],
          },
          { match: shell('emulator-5556', 'getprop', 'ro.build.version.release'), stdout: '15\n' },
        ])
        hub.setHealthSequence([
          { status: 503, body: { ok: false, error: 'stream starting' } },
          { status: 503, body: { ok: false, error: 'stream starting' } },
          { status: 200, body: { ok: true, status: 'streaming' } },
        ])
        const started = yield* drive(platform.start({ deviceId: STOPPED_AVD, name: 'Stopped AVD', booted: false }))
        expect(started).toEqual({
          id: asDeviceId('emulator-5556'),
          platform: 'android',
          name: 'Stopped AVD',
          version: 'Android 15.0',
          booted: true,
          physical: false,
        })
        const bootRequest = hub.requests.find(request => request.path === '/api/devices/boot')
        expect(bootRequest?.body).toEqual({ platform: 'android', id: 'Stopped AVD', name: 'Stopped AVD' })
        expect(hub.requests.filter(request => request.path === '/vendor/serve-emu/health')).toHaveLength(3)
        const bootPolls = commands().filter(entry => norm(entry.args).join(' ') === `-s emulator-5556 shell getprop sys.boot_completed`)
        expect(bootPolls.length).toBeGreaterThanOrEqual(2)
      }),
    ),
  )

  it.effect('tells Windows users to update an emulator that refuses -no-metrics', () =>
    scenario({ platform: 'win32', fastRunner: true }, ({ platform, hub, setRules }) =>
      Effect.gen(function* () {
        setRules([{ match: ['-no-metrics', '-version'], stderr: 'unknown option: -no-metrics\n', exitCode: 1 }])
        const refused = yield* Effect.flip(drive(platform.start({ deviceId: STOPPED_AVD, name: 'Stopped AVD', booted: false })))
        expect(refused).toMatchObject({ _tag: 'DeviceBootFailed' })
        expect(refused.message).toBe(ANDROID_EMULATOR_TOO_OLD_MESSAGE)
        expect(hub.requests).toEqual([])

        hub.setBootResponse(200, {
          ok: false,
          error: 'The emulator process exited with code 1 before coming online.',
          errors: [{ message: 'unknown option: -no-metrics' }],
        })
        setRules([
          { match: ['-no-metrics', '-version'], stderr: 'different error', exitCode: 2 },
          { match: ['devices', '-l'], stdout: 'List of devices attached\n' },
        ])
        const failed = yield* Effect.flip(drive(platform.start({ deviceId: STOPPED_AVD, name: 'Stopped AVD', booted: false })))
        expect(failed).toMatchObject({ _tag: 'DeviceBootFailed' })
        expect(failed.message).toBe(ANDROID_EMULATOR_TOO_OLD_MESSAGE)
      }),
    ),
  )

  it.effect('tells users on every system to update an emulator whose boot answer refuses -no-metrics', () =>
    scenario({ fastRunner: true }, ({ platform, hub, setRules }) =>
      Effect.gen(function* () {
        hub.setBootResponse(200, {
          ok: false,
          error: 'The emulator process exited with code 1 before coming online.',
          errors: [{ message: 'unknown option: -no-metrics' }],
        })
        setRules([{ match: ['devices', '-l'], stdout: 'List of devices attached\n' }])
        const failed = yield* Effect.flip(drive(platform.start({ deviceId: STOPPED_AVD, name: 'Stopped AVD', booted: false })))
        expect(failed).toMatchObject({ _tag: 'DeviceBootFailed' })
        expect(failed.message).toBe(ANDROID_EMULATOR_TOO_OLD_MESSAGE)
      }),
    ),
  )

  it.effect('drops avdmanager listing noise from the boot failure message', () =>
    scenario({ hub: { deviceId: 'emulator-5557' }, fastRunner: true }, ({ platform, hub, setRules }) =>
      Effect.gen(function* () {
        hub.setBootResponse(200, {
          ok: false,
          error: 'Failed while waiting for Stopped AVD to come online',
          errors: [{ message: '[android-utils] Failed to run `avdmanager list avd`: Error: missing' }, { message: 'Emulator exited with code 1.' }],
        })
        setRules([{ match: ['devices', '-l'], stdout: 'List of devices attached\n' }])
        const failed = yield* Effect.flip(drive(platform.start({ deviceId: STOPPED_AVD, name: 'Stopped AVD', booted: false })))
        expect(failed).toMatchObject({ _tag: 'DeviceBootFailed' })
        expect(failed.message).toContain('Failed while waiting for Stopped AVD to come online')
        expect(failed.message).toContain('Emulator exited with code 1.')
        expect(failed.message).not.toContain('avdmanager')
      }),
    ),
  )

  it.effect('cleans up a failed boot emulator after adb lists it, and skips cleanup when it already ended', () =>
    scenario({ hub: { deviceId: 'emulator-5557' }, fastRunner: true }, ({ platform, hub, setRules }) =>
      Effect.gen(function* () {
        hub.setBootResponse(200, {
          ok: false,
          error: 'emulator-5557 boot timed out',
          errors: [{ message: 'emulator-5557 boot timed out' }],
        })
        setRules([{ match: ['devices', '-l'], stdout: 'List of devices attached\nemulator-5557 device\n' }])
        const failed = yield* Effect.flip(drive(platform.start({ deviceId: STOPPED_AVD, name: 'Stopped AVD', booted: false })))
        expect(failed).toMatchObject({ _tag: 'DeviceBootFailed' })
        expect(failed.message).toContain('emulator-5557 boot timed out')
        const cleanup = hub.requests.filter(request => request.path === '/api/devices/shutdown')
        expect(cleanup).toHaveLength(1)
        expect(cleanup[0]?.body).toEqual({ platform: 'android', id: 'emulator-5557' })

        hub.setBootResponse(200, { ok: false, error: 'emulator-5557 process already exited' })
        setRules([{ match: ['devices', '-l'], stdout: 'List of devices attached\n' }])
        const ended = yield* Effect.flip(drive(platform.start({ deviceId: STOPPED_AVD, name: 'Stopped AVD', booted: false })))
        expect(ended.message).toContain('already exited')
        expect(hub.requests.filter(request => request.path === '/api/devices/shutdown')).toHaveLength(1)
      }),
    ),
  )

  it.effect('polls boot beyond two minutes, degrades to opening and reports an emulator that exits while warming', () =>
    scenario({ hub: { deviceId: 'emulator-5558' }, fastRunner: true }, ({ platform, hub, setRules }) =>
      Effect.gen(function* () {
        setRules([
          { match: ['devices', '-l'], stdout: 'List of devices attached\nemulator-5558 device\n' },
          { match: shell('emulator-5558', 'getprop', 'sys.boot_completed'), stdout: '0\n' },
          { match: shell('emulator-5558', 'getprop', 'ro.build.version.release'), stdout: '15\n' },
        ])
        hub.setHealthSequence([{ status: 200, body: { ok: true, status: 'streaming' } }])
        const slow = yield* drive(platform.start({ deviceId: STOPPED_AVD, name: 'Stopped AVD', booted: false }), 60, 5000)
        expect(slow.id).toBe('emulator-5558')
        expect(slow.booted).toBe(true)

        hub.setHealthSequence([{ status: 503, body: { ok: false, error: 'stream starting' } }])
        setRules([
          {
            match: ['devices', '-l'],
            stdoutSteps: [
              'List of devices attached\nemulator-5558 device\n',
              'List of devices attached\nemulator-5558 device\n',
              'List of devices attached\n',
              'List of devices attached\n',
            ],
          },
          { match: shell('emulator-5558', 'getprop', 'sys.boot_completed'), stdout: '1\n' },
        ])
        const exited = yield* Effect.flip(drive(platform.start({ deviceId: STOPPED_AVD, name: 'Stopped AVD', booted: false }), 40, 5000))
        expect(exited).toMatchObject({ _tag: 'DeviceBootFailed' })
        expect(exited.message).toContain('exited')
      }),
    ),
  )

  it.effect('shuts down emulators through the hub, never stops phones and accepts already gone emulators', () =>
    scenario({}, ({ platform, hub, setRules }) =>
      Effect.gen(function* () {
        setRules([{ match: ['devices', '-l'], stdout: 'List of devices attached\nFAKE-PHONE-01 device\n' }])
        const physical = yield* Effect.flip(platform.shutDown(PHONE))
        expect(physical).toBeInstanceOf(DeviceOperationFailed)
        expect(physical.message).toContain('physical')
        expect(hub.requests).toEqual([])

        setRules([{ match: ['devices', '-l'], stdout: 'List of devices attached\n' }])
        yield* platform.shutDown(STOPPED_AVD)
        expect(hub.requests).toEqual([])

        setRules([{ match: ['devices', '-l'], stdout: 'List of devices attached\nemulator-5554 device\n' }])
        yield* platform.shutDown(SERIAL)
        expect(hub.requests.filter(request => request.path === '/api/devices/shutdown')).toHaveLength(1)

        hub.setShutdownResponse(500, { ok: false, error: 'hub failed' })
        setRules([
          {
            match: ['devices', '-l'],
            stdoutSteps: ['List of devices attached\nemulator-5554 device\n', 'List of devices attached\n'],
          },
        ])
        yield* platform.shutDown(SERIAL)

        setRules([{ match: ['devices', '-l'], stdout: 'List of devices attached\nemulator-5554 device\n' }])
        const failure = yield* Effect.flip(platform.shutDown(SERIAL))
        expect(failure.message).toContain('hub failed')
      }),
    ),
  )

  it.effect('reads detail and runs every Android typed action with shell-quoted arguments', () =>
    scenario({}, ({ platform, hub, setRules, commands }) =>
      Effect.gen(function* () {
        const detailRules = baseCommands()
        setRules(detailRules)
        const detail = yield* platform.detail(SERIAL)
        expect(detail).toEqual({
          deviceId: SERIAL,
          platform: 'android',
          foregroundApp: 'com.fake.app',
          appearance: 'dark',
          textSize: 'small',
          reduceMotion: true,
          increaseContrast: null,
          reduceTransparency: null,
          showBorders: null,
          voiceOver: null,
          networkEnabled: true,
          liquidGlass: null,
          colorFilter: null,
          orientation: 'portrait',
          location: null,
          fold: { shape: null, stance: null, posture: 'open' },
        })

        setRules([
          ...baseCommands(),
          { match: shell(String(SERIAL), 'cmd', 'uimode', 'night', 'no'), stdout: '' },
          { match: shell(String(SERIAL), 'settings', 'put', 'system', 'font_scale', '1.3'), stdout: '' },
          { match: shell(String(SERIAL), 'settings', 'put', 'global'), stdout: '' },
          { match: shell(String(SERIAL), 'svc'), stdout: '' },
          { match: shell(String(SERIAL), 'settings', 'put', 'system', 'accelerometer_rotation', '1'), stdout: '' },
          { match: shell(String(SERIAL), 'cmd', 'window', 'user-rotation', 'free'), stdout: '' },
          { match: ['-s', String(SERIAL), 'emu', 'sensor', 'set', 'acceleration'], stdout: 'OK\n' },
          { match: ['-s', String(SERIAL), 'emu', 'geo', 'fix'], stdout: 'OK\n' },
          { match: shell(String(SERIAL), 'pm'), stdout: '' },
          { match: shell(String(SERIAL), 'am', 'start'), stdout: '' },
          { match: shell(String(SERIAL), 'monkey'), stdout: '' },
          { match: shell(String(SERIAL), 'am', 'force-stop'), stdout: '' },
          { match: ['-s', String(SERIAL), 'emu', 'unfold'], stdout: 'OK\n' },
        ])
        yield* platform.action(SERIAL, { _tag: 'setAppearance', value: 'light' })
        yield* platform.action(SERIAL, { _tag: 'setTextSize', value: 'extra-large' })
        yield* platform.action(SERIAL, { _tag: 'setToggle', setting: 'reduceMotion', value: true })
        yield* platform.action(SERIAL, { _tag: 'setToggle', setting: 'networkEnabled', value: false })
        yield* platform.action(SERIAL, { _tag: 'setOrientation', value: 'landscape_left' })
        yield* platform.action(SERIAL, { _tag: 'setLocation', latitude: 37.7749, longitude: -122.4194 })
        yield* platform.action(SERIAL, { _tag: 'clearLocation' })
        yield* platform.action(SERIAL, { _tag: 'setPermission', appId: "com.fake's app", permission: 'camera', decision: 'grant' })
        const nastyUrl = "https://fake.example/a b?q='x'&v=$(echo pwned)\nline-2"
        yield* platform.action(SERIAL, { _tag: 'openUrl', url: nastyUrl })
        yield* platform.action(SERIAL, { _tag: 'launchApp', appId: 'com.fake.app' })
        yield* platform.action(SERIAL, { _tag: 'terminateApp', appId: 'com.fake.app' })
        yield* platform.action(SERIAL, { _tag: 'setFoldPosture', posture: 'open' })

        const normalized = commands().map(entry => norm(entry.args))
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'cmd', 'uimode', 'night', 'no')])
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'settings', 'put', 'system', 'font_scale', '1.3')])
        for (const key of ['animator_duration_scale', 'transition_animation_scale', 'window_animation_scale']) {
          expect(normalized).toContainEqual([...shell(String(SERIAL), 'settings', 'put', 'global', key, '0')])
        }
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'svc', 'wifi', 'disable')])
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'svc', 'data', 'disable')])
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'settings', 'put', 'system', 'accelerometer_rotation', '1')])
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'cmd', 'window', 'user-rotation', 'free')])
        expect(normalized).toContainEqual(['-s', String(SERIAL), 'emu', 'sensor', 'set', 'acceleration', '9.81:0:0'])
        expect(normalized).toContainEqual(['-s', String(SERIAL), 'emu', 'geo', 'fix', '-122.4194', '37.7749'])
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'pm', 'grant', "com.fake's app", 'android.permission.CAMERA')])
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', nastyUrl)])
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'monkey', '-p', 'com.fake.app', '-c', 'android.intent.category.LAUNCHER', '1')])
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'am', 'force-stop', 'com.fake.app')])
        expect(normalized).toContainEqual(['-s', String(SERIAL), 'emu', 'unfold'])
        const openUrlEntry = commands().find(entry => norm(entry.args).includes('am') && norm(entry.args).includes('start'))
        expect(openUrlEntry?.args).toContain(shellQuote(nastyUrl))

        hub.setErrors([])
        setRules([
          { match: shell(String(PHONE), 'wm', 'size'), stdout: 'Physical size: 1080x2400\n' },
          { match: shell(String(PHONE), 'cmd', 'window', 'user-rotation', 'lock', '3'), stdout: '' },
        ])
        yield* platform.action(PHONE, { _tag: 'setOrientation', value: 'landscape_right' })
        expect(commands().map(entry => norm(entry.args))).toContainEqual([...shell(String(PHONE), 'cmd', 'window', 'user-rotation', 'lock', '3')])
      }),
    ),
  )

  it.effect('treats am start and monkey error lines with exit 0 as typed failures', () =>
    scenario({}, ({ platform, setRules }) =>
      Effect.gen(function* () {
        setRules([
          {
            match: shell(String(SERIAL), 'am', 'start'),
            stdout: 'Starting: Intent { act=android.intent.action.VIEW }\nError: Activity not started, unable to resolve Intent\n',
          },
          {
            match: shell(String(SERIAL), 'monkey'),
            stdout: 'Events injected: 0\n** No activities found to run, monkey aborted.\n',
          },
        ])
        const openError = yield* Effect.flip(platform.action(SERIAL, { _tag: 'openUrl', url: 'https://fake.example' }))
        expect(openError).toBeInstanceOf(DeviceOperationFailed)
        expect(openError.message).toContain('Error: Activity not started, unable to resolve Intent')

        const launchError = yield* Effect.flip(platform.action(SERIAL, { _tag: 'launchApp', appId: 'com.fake.app' }))
        expect(launchError).toBeInstanceOf(DeviceOperationFailed)
        expect(launchError.message).toContain('No activities found to run')
      }),
    ),
  )

  it.effect('tolerates one permission failure in a group and refuses unsupported actions', () =>
    scenario({}, ({ platform, setRules, commands, hub }) =>
      Effect.gen(function* () {
        setRules([
          { match: shell(String(SERIAL), 'pm', 'grant', 'com.fake.app', 'android.permission.READ_MEDIA_IMAGES'), exitCode: 1, stderr: 'denied' },
          { match: shell(String(SERIAL), 'pm', 'grant', 'com.fake.app'), stdout: '' },
          { match: shell(String(SERIAL), 'pm', 'revoke', 'com.fake.app'), stdout: '' },
          ...baseCommands(),
        ])
        yield* platform.action(SERIAL, { _tag: 'setPermission', appId: 'com.fake.app', permission: 'photos', decision: 'grant' })
        yield* platform.action(SERIAL, { _tag: 'setPermission', appId: 'com.fake.app', permission: 'location', decision: 'reset' })
        yield* platform.action(SERIAL, { _tag: 'setPermission', appId: 'com.fake.app', permission: 'motion', decision: 'grant' })
        const normalized = commands().map(entry => norm(entry.args))
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'pm', 'grant', 'com.fake.app', 'android.permission.READ_EXTERNAL_STORAGE')])
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'pm', 'revoke', 'com.fake.app', 'android.permission.ACCESS_FINE_LOCATION')])
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'pm', 'revoke', 'com.fake.app', 'android.permission.ACCESS_COARSE_LOCATION')])
        expect(normalized).toContainEqual([...shell(String(SERIAL), 'pm', 'grant', 'com.fake.app', 'android.permission.ACTIVITY_RECOGNITION')])

        for (const action of [
          { _tag: 'sendPush' as const, appId: 'com.fake.app', payload: 'hi' },
          { _tag: 'setLiquidGlass' as const, value: 'clear' as const },
          { _tag: 'setColorFilter' as const, value: 'none' as const },
          { _tag: 'shake' as const },
          { _tag: 'setDuoFoldShape' as const, shape: 'open' as const },
          { _tag: 'setDuoStance' as const, stance: 'tent' as const },
        ]) {
          const error = yield* Effect.flip(platform.action(SERIAL, action))
          expect(error).toMatchObject({ _tag: 'DeviceActionUnavailable' })
        }
        expect(hub.requests).toEqual([])
      }),
    ),
  )

  it.effect('reports an emulator without fold support as an unavailable action', () =>
    scenario({}, ({ platform, setRules, commands }) =>
      Effect.gen(function* () {
        setRules([
          {
            match: ['-s', String(SERIAL), 'emu', 'sensor', 'get', 'hinge-angle0'],
            stdout: 'KO: unknown sensor name: hinge-angle0\n',
          },
        ])
        const error = yield* Effect.flip(platform.action(SERIAL, { _tag: 'setFoldPosture', posture: 'closed' }))
        expect(error).toMatchObject({ _tag: 'DeviceActionUnavailable' })
        expect(error.message).toContain('folding')
        expect(commands().map(entry => norm(entry.args))).not.toContainEqual(['-s', String(SERIAL), 'emu', 'fold'])
      }),
    ),
  )

  it.effect('captures a complete PNG screenshot and rejects truncated output', () =>
    scenario({}, ({ platform, setRules, commands }) =>
      Effect.gen(function* () {
        setRules([
          {
            match: ['-s', String(SERIAL), 'exec-out', 'screencap', '-p'],
            stdoutBase64: Buffer.from(screenshotPng).toString('base64'),
          },
        ])
        const screenshot = platform.screenshot
        const bytes = yield* screenshot(SERIAL)
        expect(Array.from(bytes)).toEqual(Array.from(screenshotPng))
        expect(parsePng(bytes)).not.toBeNull()
        expect(commands().map(entry => norm(entry.args))).toContainEqual(['-s', String(SERIAL), 'exec-out', 'screencap', '-p'])

        const truncated = screenshotPng.slice(0, screenshotPng.length - 10)
        setRules([
          {
            match: ['-s', String(SERIAL), 'exec-out', 'screencap', '-p'],
            stdoutBase64: Buffer.from(truncated).toString('base64'),
          },
        ])
        const error = yield* Effect.flip(screenshot(SERIAL))
        expect(error.message).toContain('complete PNG')
      }),
    ),
  )

  it.effect('reads accessibility from the hub, and requires the phone helper before any hub request for a phone', () =>
    scenario({}, ({ platform, hub, setHelperAvailable }) =>
      Effect.gen(function* () {
        const snapshot = yield* platform.accessibility(SERIAL)
        expect(snapshot.screen).toEqual({ width: 1080, height: 2400 })
        expect(snapshot.elements).toHaveLength(2)
        expect(snapshot.elements[0]).toMatchObject({
          id: '0',
          label: 'Settings',
          role: 'android.widget.TextView',
          enabled: true,
          frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.08 },
        })
        expect(snapshot.elements[1]?.id).toBe('1')
        expect(hub.requests.some(request => request.path === '/vendor/serve-emu/api/accessibility' && request.deviceId === String(SERIAL))).toBe(true)

        const requestsBeforePhone = hub.requests.length
        const blocked = yield* Effect.flip(platform.accessibility(PHONE))
        expect(blocked).toBeInstanceOf(DeviceOperationFailed)
        expect(blocked.message).toContain('Android phone helper')
        expect(blocked.message).toContain('approve')
        expect(hub.requests.length).toBe(requestsBeforePhone)

        setHelperAvailable(true)
        const phoneSnapshot = yield* platform.accessibility(PHONE)
        expect(phoneSnapshot.elements).toHaveLength(2)
        expect(hub.requests.at(-1)?.deviceId).toBe(String(PHONE))
      }),
    ),
  )

  it.effect('streams foreground changes and has no Android event log', () =>
    scenario({ fastRunner: true }, ({ platform, setRules }) =>
      Effect.gen(function* () {
        setRules([
          {
            match: shell(String(SERIAL), 'dumpsys', 'window'),
            stdoutSteps: ['mCurrentFocus=Window{1 u0 com.one/com.one.MainActivity}\n', 'mCurrentFocus=Window{1 u0 com.two/com.two.MainActivity}\n'],
          },
        ])
        const frames = yield* driveStream(platform.foregroundApp(SERIAL), 2, 20, 2000)
        expect(frames).toEqual([{ appId: 'com.one' }, { appId: 'com.two' }])
        expect(Array.from(yield* Stream.runCollect(platform.eventLog(SERIAL)))).toEqual([])
      }),
    ),
  )

  it.effect('treats empty or null Android font scale output as the default text size and keeps a failed read null', () =>
    scenario({}, ({ platform, setRules }) =>
      Effect.gen(function* () {
        for (const output of ['', 'null\n']) {
          setRules(baseCommands().map(rule => (rule.match.includes('font_scale') ? { ...rule, stdout: output } : rule)))
          const detail = yield* platform.detail(SERIAL)
          expect(detail.textSize).toBe('default')
        }
        setRules(baseCommands().map(rule => (rule.match.includes('font_scale') ? { ...rule, stdout: '', exitCode: 1 } : rule)))
        const failed = yield* platform.detail(SERIAL)
        expect(failed.textSize).toBeNull()
      }),
    ),
  )

  it.effect('translates a SEMU WebSocket stream into live frames and reports a closed socket', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        const collecting = yield* Effect.forkChild(
          Stream.runCollect(Stream.take(platform.liveFrames({ deviceId: SERIAL, media: 'h264', viewerId: 'viewer-1' }), 5)),
        )
        yield* Effect.promise(() => hub.waitForVideoSocketCount(1))
        expect(hub.inputWsCount()).toBe(1)
        hub.sendVideoBinary(semuFrame(keyData, { keyframe: true, timestamp: 2_000_000 }))
        hub.sendVideoBinary(semuFrame(deltaNal, { keyframe: false, timestamp: 2_033_333 }))
        hub.sendVideoText(JSON.stringify({ type: 'video-session', size: { width: 650, height: 300 } }))
        const frames = Array.from(yield* Fiber.join(collecting))
        expect(frames[0]).toMatchObject({
          _tag: 'screen',
          screen: { width: 300, height: 650, orientation: 'portrait', quarterTurns: 0, inputAvailable: true },
        })
        expect(frames[1]).toMatchObject({ _tag: 'decoder', decoder: { codec: 'avc1.42C01F' }, timestamp: 2_000_000 })
        expect(frames[2]).toMatchObject({ _tag: 'key', flags: 1, timestamp: 2_000_000 })
        if (frames[2]?._tag === 'key') {
          expect(Array.from(frames[2].payload)).toEqual(Array.from(keyData))
        }
        expect(frames[3]).toMatchObject({ _tag: 'delta', flags: 0, timestamp: 2_033_333 })
        expect(frames[4]).toMatchObject({
          _tag: 'screen',
          screen: { width: 650, height: 300, orientation: 'landscape_left', quarterTurns: 0 },
        })
        expect(hub.requests.some(request => request.path === '/vendor/serve-emu/api' && request.deviceId === String(SERIAL))).toBe(true)
        const wsRequest = hub.requests.find(request => request.method === 'WS' && request.query['video'] === '1')
        expect(wsRequest?.query).toMatchObject({ device: String(SERIAL), video: '1', 'frame-meta': '1' })
        yield* waitUntil(() => hub.inputWsCount() === 0)

        const rejected = yield* Effect.forkChild(Stream.runCollect(platform.liveFrames({ deviceId: SERIAL, media: 'h264', viewerId: 'viewer-2' })))
        yield* waitUntil(() => hub.requests.filter(request => request.method === 'WS' && request.query['video'] === '1').length >= 2)
        yield* waitUntil(() => hub.inputWsCount() >= 1)
        yield* sleepLoop
        yield* sleepLoop
        hub.dropSockets(1011)
        const closed = Array.from(yield* Fiber.join(rejected))
        expect(closed.at(-1)).toMatchObject({ _tag: 'end', reason: 'stream-failed' })
        yield* waitUntil(() => hub.inputWsCount() === 0)
      }),
    ),
  )

  it.effect('trusts a SEMU header key flag and scans only keyframes or headerless frames for codec', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        const collecting = yield* Effect.forkChild(
          Stream.runCollect(Stream.take(platform.liveFrames({ deviceId: SERIAL, media: 'h264', viewerId: 'viewer-header' }), 5)),
        )
        yield* Effect.promise(() => hub.waitForVideoSocketCount(1))
        hub.sendVideoBinary(semuFrame(keyData, { keyframe: false, timestamp: 2_000_000 }))
        hub.sendVideoBinary(semuFrame(deltaNal, { keyframe: true, timestamp: 2_033_333 }))
        hub.sendVideoBinary(keyData)
        const frames = Array.from(yield* Fiber.join(collecting))
        expect(frames.map(frame => frame._tag)).toEqual(['screen', 'delta', 'key', 'decoder', 'key'])
        expect(frames[1]).toMatchObject({ _tag: 'delta', flags: 0, timestamp: 2_000_000 })
        expect(frames[2]).toMatchObject({ _tag: 'key', flags: 1, timestamp: 2_033_333 })
        expect(frames[3]).toMatchObject({ _tag: 'decoder', decoder: { codec: 'avc1.42C01F' } })
      }),
    ),
  )

  it.effect('ends a slow viewer with stream-failed when its queue is full', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        const sleeping = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const framesRef = yield* Ref.make<ReadonlyArray<LiveFrame>>([])
        const consuming = yield* Effect.forkChild(
          platform.liveFrames({ deviceId: SERIAL, media: 'h264', viewerId: 'viewer-slow' }).pipe(
            Stream.runForEach(frame =>
              Effect.gen(function* () {
                const collected = yield* Ref.updateAndGet(framesRef, list => [...list, frame])
                if (frame._tag === 'screen' && collected.length === 1) {
                  yield* Deferred.succeed(sleeping, undefined).pipe(Effect.ignore)
                  yield* Deferred.await(release)
                }
              }),
            ),
          ),
        )
        yield* Effect.promise(() => hub.waitForVideoSocketCount(1))
        yield* Deferred.await(sleeping)
        for (let index = 0; index < 12; index += 1) {
          hub.sendVideoBinary(semuFrame(deltaNal, { keyframe: false, timestamp: 3_000_000 + index * 33_333 }))
        }
        yield* waitUntil(() => hub.videoWsCount() === 0)
        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(consuming)
        const frames = yield* Ref.get(framesRef)
        expect(frames[0]).toMatchObject({ _tag: 'screen' })
        expect(frames.at(-1)).toMatchObject({ _tag: 'end', reason: 'stream-failed' })
        expect(frames.some(frame => frame._tag === 'delta')).toBe(false)

        const reconnected = yield* Effect.forkChild(
          Stream.runCollect(Stream.take(platform.liveFrames({ deviceId: SERIAL, media: 'h264', viewerId: 'viewer-slow-again' }), 3)),
        )
        yield* Effect.promise(() => hub.waitForVideoSocketCount(1))
        hub.sendVideoBinary(semuFrame(keyData, { keyframe: true, timestamp: 4_000_000 }))
        const next = Array.from(yield* Fiber.join(reconnected))
        expect(next.map(frame => frame._tag)).toEqual(['screen', 'decoder', 'key'])
        expect(next[1]).toMatchObject({ _tag: 'decoder', decoder: { codec: 'avc1.42C01F' }, timestamp: 4_000_000 })
      }),
    ),
  )

  it.effect('ends viewers with device-closed on shutdown', () =>
    scenario({}, ({ platform, hub, setRules }) =>
      Effect.gen(function* () {
        setRules([{ match: ['devices', '-l'], stdout: 'List of devices attached\nemulator-5554 device\n' }])
        const collecting = yield* Effect.forkChild(Stream.runCollect(platform.liveFrames({ deviceId: SERIAL, media: 'h264', viewerId: 'viewer-shutdown' })))
        yield* Effect.promise(() => hub.waitForVideoSocketCount(1))
        yield* waitUntil(() => hub.inputWsCount() >= 1)
        yield* platform.shutDown(SERIAL)
        const frames = Array.from(yield* Fiber.join(collecting))
        expect(frames.at(-1)).toMatchObject({ _tag: 'end', reason: 'device-closed' })
        yield* waitUntil(() => hub.inputWsCount() === 0)
      }),
    ),
  )

  it.effect('shares one input socket while any viewer is active and closes it with the last viewer', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        const first = yield* Effect.forkChild(Stream.runCollect(platform.liveFrames({ deviceId: SERIAL, media: 'h264', viewerId: 'viewer-one' })))
        yield* Effect.promise(() => hub.waitForVideoSocketCount(1))
        yield* waitUntil(() => hub.inputWsCount() === 1)
        const second = yield* Effect.forkChild(Stream.runCollect(platform.liveFrames({ deviceId: SERIAL, media: 'h264', viewerId: 'viewer-two' })))
        yield* Effect.promise(() => hub.waitForVideoSocketCount(2))
        expect(hub.inputWsCount()).toBe(1)
        yield* Fiber.interrupt(first)
        yield* waitUntil(() => hub.videoWsCount() === 1)
        expect(hub.inputWsCount()).toBe(1)
        yield* Fiber.interrupt(second)
        yield* waitUntil(() => hub.videoWsCount() === 0)
        yield* waitUntil(() => hub.inputWsCount() === 0)
      }),
    ),
  )

  it.effect('requires the phone helper before opening a phone stream and refuses Android JPEG live media', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        const phoneError = yield* Effect.flip(Stream.runCollect(platform.liveFrames({ deviceId: PHONE, media: 'h264', viewerId: 'viewer-phone' })))
        expect(phoneError).toBeInstanceOf(DeviceOperationFailed)
        expect(phoneError.message).toContain('Android phone helper')
        expect(phoneError.message).toContain('approve')
        expect(hub.requests).toEqual([])

        const jpegError = yield* Effect.flip(Stream.runCollect(platform.liveFrames({ deviceId: SERIAL, media: 'jpeg', viewerId: 'viewer-jpeg' })))
        expect(jpegError.message).toContain('H.264')
        expect(hub.requests).toEqual([])
      }),
    ),
  )

  it.effect('sends Android input batches over the input socket, splits text and rotates when asked', () =>
    scenario({}, ({ platform, hub, setRules, commands }) =>
      Effect.gen(function* () {
        setRules([
          { match: shell(String(SERIAL), 'wm', 'size'), stdout: 'Physical size: 1080x2400\n' },
          { match: shell(String(SERIAL), 'dumpsys', 'window', 'displays'), stdout: 'mCurrentRotation=ROTATION_0\n' },
          { match: shell(String(SERIAL), 'settings', 'put', 'system', 'accelerometer_rotation', '1'), stdout: '' },
          { match: shell(String(SERIAL), 'cmd', 'window', 'user-rotation', 'free'), stdout: '' },
          { match: ['-s', String(SERIAL), 'emu', 'sensor', 'set', 'acceleration'], stdout: 'OK\n' },
        ])
        const text = 'é'.repeat(160)
        yield* platform.input(SERIAL, [
          { _tag: 'pointer', action: 'begin', x: 0.1, y: 0.2 },
          { _tag: 'pointer', action: 'move', x: 0.2, y: 0.3 },
          { _tag: 'pointer', action: 'end', x: 0.3, y: 0.4 },
          { _tag: 'key', action: 'down', code: 'Escape', key: 'Escape', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
          { _tag: 'key', action: 'down', code: 'Enter', key: 'Enter', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
          { _tag: 'key', action: 'down', code: 'KeyA', key: 'a', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
          { _tag: 'key', action: 'up', code: 'Enter', key: 'Enter', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
          { _tag: 'button', button: 'home' },
          { _tag: 'text', text },
        ])
        expect(hub.wsMessages.map(message => message.payload)).toEqual([
          { type: 'touch', action: 'down', x: 0.1, y: 0.2 },
          { type: 'touch', action: 'move', x: 0.2, y: 0.3, ack: false },
          { type: 'touch', action: 'up', x: 0.3, y: 0.4 },
          { type: 'back' },
          { type: 'key', keycode: 66 },
          { type: 'text', text: 'a' },
          { type: 'home' },
          { type: 'text', text: 'é'.repeat(150) },
          { type: 'text', text: 'é'.repeat(10) },
        ])
        const wsRequest = hub.requests.find(request => request.method === 'WS')
        expect(wsRequest?.query).toMatchObject({ device: String(SERIAL), video: '0' })

        hub.setWsAck({ ok: false, error: 'input refused by device' })
        const refused = yield* Effect.flip(platform.input(SERIAL, [{ _tag: 'button', button: 'back' }]))
        expect(refused.message).toContain('input refused by device')
        hub.setWsAck({ ok: true })

        const socketRequestsBeforeRotate = hub.requests.filter(request => request.method === 'WS').length
        yield* platform.input(SERIAL, [{ _tag: 'rotate' }])
        expect(hub.requests.filter(request => request.method === 'WS')).toHaveLength(socketRequestsBeforeRotate)
        expect(commands().map(entry => norm(entry.args))).toContainEqual(['-s', String(SERIAL), 'emu', 'sensor', 'set', 'acceleration', '9.81:0:0'])
      }),
    ),
  )

  it.effect('keeps one input socket across a drag in separate batches and closes it after idle', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'begin', x: 0.1, y: 0.1 }])
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'move', x: 0.2, y: 0.2 }])
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'move', x: 0.3, y: 0.3 }])
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'move', x: 0.4, y: 0.4 }])
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'end', x: 0.4, y: 0.4 }])
        expect(hub.requests.filter(request => request.method === 'WS' && request.query['video'] === '0')).toHaveLength(1)
        expect(hub.wsMessages.map(message => message.payload)).toEqual([
          { type: 'touch', action: 'down', x: 0.1, y: 0.1 },
          { type: 'touch', action: 'move', x: 0.2, y: 0.2, ack: false },
          { type: 'touch', action: 'move', x: 0.3, y: 0.3, ack: false },
          { type: 'touch', action: 'move', x: 0.4, y: 0.4, ack: false },
          { type: 'touch', action: 'up', x: 0.4, y: 0.4 },
        ])
        expect(hub.liftedFingerCount()).toBe(0)

        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'begin', x: 0.5, y: 0.5 }])
        yield* TestClock.adjust(Duration.millis(1600))
        yield* waitUntil(() => hub.inputWsCount() === 0)
        expect(hub.liftedFingerCount()).toBe(1)
      }),
    ),
  )

  it.effect('reports a dropped input socket clearly but lets other input use a new socket', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'begin', x: 0.2, y: 0.2 }])
        expect(hub.inputWsCount()).toBe(1)
        hub.dropSockets(1011)
        yield* waitUntil(() => hub.inputWsCount() === 0)
        for (let index = 0; index < 50; index += 1) {
          yield* sleepLoop
        }
        const error = yield* Effect.flip(platform.input(SERIAL, [{ _tag: 'pointer', action: 'move', x: 0.3, y: 0.3 }]))
        expect(error).toBeInstanceOf(DeviceOperationFailed)
        expect(error.message).toContain('dropped')
        expect(error.message).toContain('gesture')
        expect(hub.requests.filter(request => request.method === 'WS' && request.query['video'] === '0')).toHaveLength(1)
        yield* platform.input(SERIAL, [{ _tag: 'button', button: 'home' }])
        expect(hub.requests.filter(request => request.method === 'WS' && request.query['video'] === '0')).toHaveLength(2)
        expect(hub.inputWsCount()).toBe(1)
        expect(hub.wsMessages.at(-1)?.payload).toEqual({ type: 'home' })
        const moveError = yield* Effect.flip(platform.input(SERIAL, [{ _tag: 'pointer', action: 'move', x: 0.5, y: 0.5 }]))
        expect(moveError.message).toContain('gesture')
      }),
    ),
  )

  it.effect('clears a lost gesture at its end while still refusing the lost pointer events', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'begin', x: 0.2, y: 0.2 }])
        hub.dropSockets(1011)
        yield* waitUntil(() => hub.inputWsCount() === 0)
        for (let index = 0; index < 50; index += 1) {
          yield* sleepLoop
        }
        const endError = yield* Effect.flip(platform.input(SERIAL, [{ _tag: 'pointer', action: 'end', x: 0.2, y: 0.2 }]))
        expect(endError.message).toContain('dropped')
        expect(endError.message).toContain('gesture')
        expect(hub.inputWsCount()).toBe(0)
        yield* platform.input(SERIAL, [
          {
            _tag: 'key',
            action: 'down',
            code: 'Enter',
            key: 'Enter',
            modifiers: { alt: false, ctrl: false, meta: false, shift: false },
          },
        ])
        expect(hub.inputWsCount()).toBe(1)
        expect(hub.wsMessages.at(-1)?.payload).toEqual({ type: 'key', keycode: 66 })
      }),
    ),
  )

  it.effect('lets non-pointer events of a lost-gesture batch through on a new socket', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'begin', x: 0.2, y: 0.2 }])
        hub.dropSockets(1011)
        yield* waitUntil(() => hub.inputWsCount() === 0)
        for (let index = 0; index < 50; index += 1) {
          yield* sleepLoop
        }
        const error = yield* Effect.flip(
          platform.input(SERIAL, [
            { _tag: 'pointer', action: 'move', x: 0.3, y: 0.3 },
            { _tag: 'button', button: 'home' },
          ]),
        )
        expect(error.message).toContain('gesture')
        expect(hub.wsMessages.at(-1)?.payload).toEqual({ type: 'home' })
      }),
    ),
  )

  it.effect('reports a refusal of an unacknowledged move after sending the next batch', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'begin', x: 0.2, y: 0.2 }])
        hub.setWsAck({ ok: false, error: 'move refused' })
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'move', x: 0.3, y: 0.3 }])
        for (let index = 0; index < 50; index += 1) {
          yield* sleepLoop
        }
        hub.setWsAck({ ok: true })
        const error = yield* Effect.flip(platform.input(SERIAL, [{ _tag: 'pointer', action: 'end', x: 0.3, y: 0.3 }]))
        expect(error).toBeInstanceOf(DeviceOperationFailed)
        expect(error.message).toContain('move refused')
        expect(hub.wsMessages.at(-1)?.payload).toEqual({ type: 'touch', action: 'up', x: 0.3, y: 0.3 })
        yield* platform.input(SERIAL, [
          { _tag: 'pointer', action: 'begin', x: 0.4, y: 0.4 },
          { _tag: 'pointer', action: 'end', x: 0.4, y: 0.4 },
        ])
        expect(hub.wsMessages.slice(-2).map(message => message.payload)).toEqual([
          { type: 'touch', action: 'down', x: 0.4, y: 0.4 },
          { type: 'touch', action: 'up', x: 0.4, y: 0.4 },
        ])
      }),
    ),
  )

  it.effect('reopens the input socket and retries a begin once when the finger is already down', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'begin', x: 0.2, y: 0.2 }])
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'begin', x: 0.3, y: 0.3 }])
        expect(hub.requests.filter(request => request.method === 'WS' && request.query['video'] === '0')).toHaveLength(2)
        yield* waitUntil(() => hub.inputWsCount() === 1)
        yield* waitUntil(() => hub.liftedFingerCount() === 1)
        expect(hub.wsMessages.map(message => message.payload)).toEqual([
          { type: 'touch', action: 'down', x: 0.2, y: 0.2 },
          { type: 'touch', action: 'down', x: 0.3, y: 0.3 },
          { type: 'touch', action: 'down', x: 0.3, y: 0.3 },
        ])
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'end', x: 0.3, y: 0.3 }])
        expect(hub.wsMessages.at(-1)?.payload).toEqual({ type: 'touch', action: 'up', x: 0.3, y: 0.3 })
      }),
    ),
  )

  it.effect('marks a gesture lost when closing the input socket after an unanswered event', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        yield* platform.input(SERIAL, [{ _tag: 'pointer', action: 'begin', x: 0.2, y: 0.2 }])
        hub.setWsAckHang(true)
        const ending = yield* Effect.forkChild(platform.input(SERIAL, [{ _tag: 'pointer', action: 'end', x: 0.2, y: 0.2 }]))
        yield* Effect.promise(() => hub.waitForWsMessageCount(2))
        const timeout = yield* Effect.flip(drive(Fiber.join(ending)))
        expect(timeout).toBeInstanceOf(DeviceOperationFailed)
        expect(timeout.message).toContain('did not answer')
        yield* waitUntil(() => hub.inputWsCount() === 0)
        const lost = yield* Effect.flip(platform.input(SERIAL, [{ _tag: 'pointer', action: 'move', x: 0.3, y: 0.3 }]))
        expect(lost.message).toContain('dropped')
        expect(lost.message).toContain('gesture')
        expect(lost.message).not.toContain('pointer is not down')
        expect(hub.requests.filter(request => request.method === 'WS' && request.query['video'] === '0')).toHaveLength(1)
        hub.setWsAckHang(false)
        yield* platform.input(SERIAL, [
          { _tag: 'pointer', action: 'begin', x: 0.4, y: 0.4 },
          { _tag: 'pointer', action: 'end', x: 0.4, y: 0.4 },
        ])
        expect(hub.requests.filter(request => request.method === 'WS' && request.query['video'] === '0')).toHaveLength(2)
      }),
    ),
  )

  it.effect('reports the hub refusal of a move without a down', () =>
    scenario({}, ({ platform }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(platform.input(SERIAL, [{ _tag: 'pointer', action: 'move', x: 0.5, y: 0.5 }]))
        expect(error).toBeInstanceOf(DeviceOperationFailed)
        expect(error.message).toContain('pointer is not down')
      }),
    ),
  )

  it.effect('refuses phone input before the phone helper is installed', () =>
    scenario({}, ({ platform, hub }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(platform.input(PHONE, [{ _tag: 'pointer', action: 'begin', x: 0.5, y: 0.5 }]))
        expect(error).toBeInstanceOf(DeviceOperationFailed)
        expect(error.message).toContain('Android phone helper')
        expect(hub.requests).toEqual([])
      }),
    ),
  )

  it.effect('closes input sockets and ends viewers when the platform scope ends', () =>
    scenario({}, ({ hub, sdkDir, binDir, tempDir }) =>
      Effect.gen(function* () {
        const hubService = createAndroidLoopbackHub(hub.baseUrl)
        const tools = yield* makeFakeDeviceTools()
        // The layer reads the host's environment: it gets this scenario's SDK, so a host without one runs the test too.
        const host = yield* Host
        const scenarioHost = { ...host, env: Effect.succeed({ PATH: binDir, HOME: join(tempDir, 'home'), ANDROID_HOME: sdkDir }) }
        const program = Effect.scoped(
          Effect.gen(function* () {
            const services = yield* Layer.build(
              layerDevicePlatformAndroid.pipe(Layer.provide(Layer.mergeAll(Layer.succeed(DeviceHub, hubService), Layer.succeed(DeviceTools, tools)))),
            )
            const service = Context.get(services, DevicePlatformAndroid)
            yield* Effect.forkChild(Stream.runCollect(service.liveFrames({ deviceId: SERIAL, media: 'h264', viewerId: 'viewer-scope' })))
            yield* Effect.promise(() => hub.waitForVideoSocketCount(1))
            return yield* Effect.never
          }),
        ).pipe(Effect.provideService(Host, scenarioHost))
        const fiber = yield* Effect.forkChild(program)
        yield* Effect.promise(() => hub.waitForVideoSocketCount(1))
        yield* waitUntil(() => hub.inputWsCount() >= 1)
        yield* Fiber.interrupt(fiber)
        yield* waitUntil(() => hub.inputWsCount() === 0)
        yield* waitUntil(() => hub.videoWsCount() === 0)
      }),
    ),
  )

  it.effect('provides the Android platform layer from DeviceHub and DeviceTools in context', () =>
    scenario({}, ({ hub, platform }) =>
      Effect.gen(function* () {
        const hubService = createAndroidLoopbackHub(hub.baseUrl)
        const tools = yield* makeFakeDeviceTools()
        const layerPlatform = yield* Effect.scoped(
          Effect.gen(function* () {
            const services = yield* Layer.build(
              layerDevicePlatformAndroid.pipe(Layer.provide(Layer.mergeAll(Layer.succeed(DeviceHub, hubService), Layer.succeed(DeviceTools, tools)))),
            )

            return Context.get(services, DevicePlatformAndroid)
          }),
        )
        expect(layerPlatform.platform).toBe('android')
        expect((yield* platform.availability).available).toBe(true)
      }),
    ),
  )
})
