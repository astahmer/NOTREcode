import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from '../support/node-sync.ts'
import { tmpdir } from '../support/node-sync.ts'
import { dirname, join, resolve } from '../support/node-sync.ts'
import { describe, expect, it } from '@effect/vitest'
import { Deferred, Duration, Effect, Fiber, Option, Queue, Ref, Schema, Stream } from 'effect'
import type { Cause, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { LIVE_FRAME_MAX_BYTES } from '../../src/domain/device-live.ts'
import type { LiveFrame } from '../../src/domain/device-live.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'
import { DeviceOperationFailed } from '../../src/domain/device-errors.ts'
import type { DevicePlatformShape } from '../../src/server/device-platform.ts'
import type { DeviceHubShape, HubRequest } from '../../src/server/device-hub.ts'
import type { DeviceCockpitOperationError } from '../../src/domain/device-errors.ts'
import { makeDevicePlatformIos } from '../../src/server/device-platform-ios.ts'
import type { CommandResult, CommandRunner } from '../../src/server/ios-command-runner.ts'
import { parsePng } from '../../src/server/png.ts'
import type { IosPlatformOptions } from '../../src/server/device-platform-ios.ts'
import type { KeyModifiers, LiveInputEvent } from '../../src/domain/device-input.ts'
import { isJsonObject } from '../../src/server/json.ts'
import type { Json } from '../../src/server/json.ts'
import { FAKE_IOS_DEVICE_ID, FAKE_IOS_EXTRA_ID, createLoopbackHub, fakeSimctlJson, startFakeIosHub } from '../support/fake-ios-hub.ts'
import type { FakeIosHub, FakeIosHubOptions } from '../support/fake-ios-hub.ts'
import { nodeServicesLayer } from '../support/node-platform.ts'

const DEVICE_ID = asDeviceId(FAKE_IOS_DEVICE_ID)
const FAKE_HUB_ENTRY = '/opt/fake-tools/node_modules/expo-device-hub/dist/server/cli.mjs'
const HUB_ROOT = resolve(dirname(FAKE_HUB_ENTRY), '..', '..')
const AX_SETTINGS = resolve(HUB_ROOT, 'vendor', 'serve-sim', 'dist', 'simax', 'serve-sim-ax-settings')
const SERVE_SIM_CLI = resolve(HUB_ROOT, 'vendor', 'serve-sim', 'dist', 'serve-sim.js')
const FIXTURE_DIR = new URL('../support/fixtures/ios/', import.meta.url)
const STILL_JPEG = readFileSync(new URL('still.jpg', FIXTURE_DIR))
const SCREENSHOT_PNG = readFileSync(new URL('screenshot-1179.png', FIXTURE_DIR))
const RAW_PICTURE = { width: 1180, height: 2556 } as const
const SCREENSHOT_SIZE = { width: 1179, height: 2556 } as const

interface CommandRule {
  readonly match: ReadonlyArray<string>
  readonly stdout?: string
  readonly stderr?: string
  readonly exitCode?: number
}

interface CommandLog {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly stdin: string
  readonly secretSeen: boolean
}

interface ScenarioContext {
  readonly hub: FakeIosHub
  readonly platform: DevicePlatformShape
  readonly tempDir: string
  readonly binDir: string
  readonly emptyBinDir: string
  readonly logPath: string
  readonly setBehavior: (rules: ReadonlyArray<CommandRule>) => void
  readonly commands: () => ReadonlyArray<CommandLog>
}

interface ScenarioOptions {
  readonly hub?: FakeIosHubOptions
  readonly noHubEntry?: boolean
  readonly platform?: Partial<Omit<IosPlatformOptions, 'hubEntryPath'>>
}

const commandScript = (logPath: string, behaviorPath: string): string =>
  `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
let stdin = ''
try { stdin = fs.readFileSync(0, 'utf8') } catch {}
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ command: path.basename(process.argv[1] || ''), args, stdin, secretSeen: process.env.SECRET_TOKEN !== undefined }) + '\\n')
const rules = JSON.parse(fs.readFileSync(${JSON.stringify(behaviorPath)}, 'utf8'))
const rule = rules.find(entry => entry.match.every((value, index) => args[index] === value))
if (rule) {
  if (rule.stdout) process.stdout.write(rule.stdout)
  if (rule.stderr) process.stderr.write(rule.stderr)
  process.exitCode = rule.exitCode ?? 0
}
`
const CommandLogSchema = Schema.Struct({
  command: Schema.String,
  args: Schema.Array(Schema.String),
  stdin: Schema.String,
  secretSeen: Schema.Boolean,
})
const decodeCommandLog = Schema.decodeUnknownSync(Schema.fromJsonString(CommandLogSchema))

const readCommands = (logPath: string): ReadonlyArray<CommandLog> =>
  readFileSync(logPath, 'utf8')
    .split('\n')
    .flatMap(line => (line.trim() === '' ? [] : [decodeCommandLog(line)]))

interface DefaultsBehavior {
  readonly stdout?: string
  readonly failure?: string
  readonly started?: Deferred.Deferred<void>
  readonly gate?: Deferred.Deferred<void>
  readonly retry?: DefaultsBehavior
}

interface LayoutBehavior {
  keyboards?: DefaultsBehavior
  languages?: DefaultsBehavior
}

interface LayoutCommand {
  readonly command: string
  readonly args: ReadonlyArray<string>
}

const okResult = (stdout: string): CommandResult => ({ stdout, stderr: '', exitCode: 0, signal: null })

const layoutRunner = (behavior: LayoutBehavior) => {
  const calls: Array<LayoutCommand> = []
  const attempts = new Map<string, number>()
  const defaults = (key: string, spec: DefaultsBehavior | undefined): Effect.Effect<CommandResult, DeviceOperationFailed> =>
    Effect.gen(function* () {
      const attempt = attempts.get(key) ?? 0
      attempts.set(key, attempt + 1)
      const active = attempt === 0 ? spec : (spec?.retry ?? spec)
      if (active === undefined) {
        return yield* new DeviceOperationFailed({ message: 'defaults key is missing' })
      }
      if (active.started !== undefined) {
        yield* Deferred.succeed(active.started, undefined).pipe(Effect.ignore)
      }
      if (active.gate !== undefined) {
        yield* Deferred.await(active.gate)
      }
      if (active.failure !== undefined) {
        return yield* new DeviceOperationFailed({ message: active.failure })
      }

      return okResult(active.stdout ?? '')
    })
  const runner: CommandRunner = {
    run: (command, args) =>
      Effect.gen(function* () {
        calls.push({ command, args })
        if (command === 'xcrun' && args[0] === 'simctl' && args[1] === 'list' && args[2] === 'devices') {
          return okResult(JSON.stringify(fakeSimctlJson()))
        }
        if (command === 'xcrun' && args[0] === 'simctl' && args[1] === 'spawn' && args[3] === 'defaults' && args[4] === 'read' && args[5] === '-g') {
          return yield* defaults(
            args[6] ?? '',
            args[6] === 'AppleKeyboards' ? behavior.keyboards : args[6] === 'AppleLanguages' ? behavior.languages : undefined,
          )
        }
        return yield* new DeviceOperationFailed({ message: `unexpected command ${command} ${args.join(' ')}` })
      }),
  }
  return { runner, calls }
}

const defaultsKeys = (calls: ReadonlyArray<LayoutCommand>): ReadonlyArray<string | undefined> =>
  calls.flatMap(call => {
    const args = call.args
    return call.command === 'xcrun' && args[0] === 'simctl' && args[1] === 'spawn' && args[3] === 'defaults' && args[4] === 'read' && args[5] === '-g'
      ? [args[6]]
      : []
  })

const nextTick = (): Effect.Effect<void> =>
  Effect.promise(
    () =>
      new Promise<void>(resolve => {
        setImmediate(resolve)
      }),
  )

const noModifiers: KeyModifiers = { alt: false, ctrl: false, meta: false, shift: false }
const keyDown = (code: string, key: string, modifiers: KeyModifiers = noModifiers): LiveInputEvent => ({
  _tag: 'key',
  action: 'down',
  code,
  key,
  modifiers,
})
const keyUp = (code: string, key: string, modifiers: KeyModifiers = noModifiers): LiveInputEvent => ({
  _tag: 'key',
  action: 'up',
  code,
  key,
  modifiers,
})

const parseUsage = (payload: Json | null | undefined): number | null => {
  if (!isJsonObject(payload)) {
    return null
  }
  const usage = payload['usage']
  return typeof usage === 'number' ? usage : null
}

const probeKeyA = (hub: FakeIosHub, platform: DevicePlatformShape) =>
  Effect.gen(function* () {
    const before = hub.wsMessages.length
    yield* platform.input(DEVICE_ID, [keyDown('KeyA', 'a'), keyUp('KeyA', 'a')])
    expect(yield* waitForWsMessages(hub, before + 2)).toBe(true)

    return hub.wsMessages.slice(before).map(message => message.payload)
  })

const waitForFrenchLayout = (hub: FakeIosHub, platform: DevicePlatformShape) =>
  Effect.gen(function* () {
    for (let index = 0; index < 100; index += 1) {
      yield* nextTick()
      const payloads = yield* probeKeyA(hub, platform)
      if (parseUsage(payloads[0]) === 0x14) {
        return payloads
      }
    }

    return null
  })

const scenario = <A>(
  options: ScenarioOptions,
  run: (context: ScenarioContext) => Effect.Effect<A, unknown, ChildProcessSpawner.ChildProcessSpawner | Path.Path>,
): Effect.Effect<A, unknown, never> =>
  Effect.scoped(
    Effect.gen(function* () {
      const hub = yield* Effect.acquireRelease(
        Effect.promise(() => startFakeIosHub(options.hub)),
        hub => Effect.promise(() => hub.close()),
      )
      const tempDir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'ios-platform-test-'))),
        dir => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      )
      const binDir = join(tempDir, 'bin')
      const emptyBinDir = join(tempDir, 'empty')
      const logPath = join(tempDir, 'commands.jsonl')
      const behaviorPath = join(tempDir, 'behavior.json')
      yield* Effect.sync(() => {
        mkdirSync(binDir)
        mkdirSync(emptyBinDir)
        const script = commandScript(logPath, behaviorPath)
        writeFileSync(join(binDir, 'xcrun'), script, { mode: 0o755 })
        writeFileSync(join(binDir, 'xcode-select'), script, { mode: 0o755 })
        writeFileSync(join(binDir, 'node'), script, { mode: 0o755 })
        writeFileSync(logPath, '')
      })
      const setBehavior = (rules: ReadonlyArray<CommandRule>): void => {
        writeFileSync(behaviorPath, JSON.stringify([...rules, { match: ['simctl', 'list', 'devices', '--json'], stdout: JSON.stringify(fakeSimctlJson()) }]))
      }
      setBehavior([])
      const env = { PATH: binDir, SECRET_TOKEN: 'secret-looking-value' }
      const baseOptions: IosPlatformOptions = { platform: 'darwin', env, nodePath: join(binDir, 'node') }
      const withEntry: IosPlatformOptions = options.noHubEntry === true ? baseOptions : { ...baseOptions, hubEntryPath: () => Effect.succeed(FAKE_HUB_ENTRY) }
      const platformOptions: IosPlatformOptions = options.platform === undefined ? withEntry : { ...withEntry, ...options.platform }
      const platform = yield* makeDevicePlatformIos(createLoopbackHub(hub.baseUrl), platformOptions)
      const result = yield* run({
        hub,
        platform,
        tempDir,
        binDir,
        emptyBinDir,
        logPath,
        setBehavior,
        commands: () => readCommands(logPath),
      })

      expect(hub.violations).toEqual([])
      for (const request of hub.requests) {
        if (request.method === 'GET' && request.path === '/api/devices') {
          continue
        }
        expect(request.deviceId).toBe(hub.deviceId)
      }
      return result
    }),
  ).pipe(Effect.provide(nodeServicesLayer))

const collectLive = <E>(stream: Stream.Stream<LiveFrame, E>, count: number): Effect.Effect<ReadonlyArray<LiveFrame>, E> =>
  Effect.map(Stream.runCollect(Stream.take(stream, count)), collected => Array.from(collected))

const xcrunArgs = (commands: ReadonlyArray<CommandLog>): ReadonlyArray<ReadonlyArray<string>> =>
  commands.flatMap(entry => (entry.command === 'xcrun' ? [entry.args] : []))

const advanceUntil = (condition: () => boolean, steps = 40, stepMs = 100) =>
  Effect.gen(function* () {
    for (let index = 0; index < steps; index += 1) {
      if (condition()) {
        return true
      }
      yield* TestClock.adjust(Duration.millis(stepMs))
      yield* Effect.promise(
        () =>
          new Promise<void>(resolve => {
            setImmediate(resolve)
          }),
      )
    }

    return condition()
  })

const waitForWsMessages = (hub: FakeIosHub, count: number) =>
  Effect.gen(function* () {
    for (let index = 0; index < 200; index += 1) {
      if (hub.wsMessages.length >= count) {
        return true
      }
      yield* Effect.promise(
        () =>
          new Promise<void>(resolve => {
            setImmediate(resolve)
          }),
      )
    }

    return hub.wsMessages.length >= count
  })

const avccRecord = (tag: number, payload: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = Buffer.alloc(5 + payload.length)
  out.writeUInt32BE(payload.length + 1, 0)
  out[4] = tag
  out.set(payload, 5)
  return new Uint8Array(out)
}

describe('DevicePlatformIos', () => {
  it.effect(
    'answers platform availability with actionable reasons',
    () =>
      scenario({}, ({ hub, platform, binDir, emptyBinDir, setBehavior, commands }) =>
        Effect.gen(function* () {
          expect(yield* platform.availability).toEqual({ available: true, reason: null, listIncomplete: false })
          expect(commands()).toContainEqual(expect.objectContaining({ command: 'xcode-select', args: ['-p'] }))
          expect(xcrunArgs(commands())).toContainEqual(['--find', 'simctl'])
          const afterSuccess = commands().length
          setBehavior([{ match: ['-p'], exitCode: 1, stderr: 'No developer tools' }])
          expect(yield* platform.availability).toEqual({ available: true, reason: null, listIncomplete: false })
          expect(commands()).toHaveLength(afterSuccess)
          setBehavior([])
          const linux = yield* makeDevicePlatformIos(createLoopbackHub(hub.baseUrl), { platform: 'linux', env: { PATH: binDir } })
          expect(yield* linux.availability).toEqual({
            available: false,
            reason: 'iOS Simulators need macOS with Xcode.',
            listIncomplete: false,
          })
          const noTools = yield* makeDevicePlatformIos(createLoopbackHub(hub.baseUrl), { platform: 'darwin', env: { PATH: emptyBinDir } })
          expect(yield* noTools.availability).toEqual({
            available: false,
            reason: 'Xcode command line tools were not found.',
            listIncomplete: false,
          })
          setBehavior([{ match: ['-p'], exitCode: 1, stderr: 'No developer tools' }])
          const missingTools = yield* makeDevicePlatformIos(createLoopbackHub(hub.baseUrl), { platform: 'darwin', env: { PATH: binDir } })
          const beforeMissingTools = commands().length
          expect(yield* missingTools.availability).toEqual({
            available: false,
            reason: 'Xcode command line tools were not found.',
            listIncomplete: false,
          })
          const afterMissingTools = commands().slice(beforeMissingTools)
          expect(afterMissingTools.some(entry => entry.command === 'xcode-select')).toBe(true)
          expect(afterMissingTools.some(entry => entry.command === 'xcrun')).toBe(false)
          setBehavior([{ match: ['--find', 'simctl'], exitCode: 1, stderr: 'Xcode is required' }])
          const noXcode = yield* makeDevicePlatformIos(createLoopbackHub(hub.baseUrl), { platform: 'darwin', env: { PATH: binDir } })
          const beforeNoXcode = commands().length
          expect(yield* noXcode.availability).toEqual({
            available: false,
            reason: 'Xcode was not found. Install Xcode to use iOS Simulators.',
            listIncomplete: false,
          })
          const afterNoXcode = commands().slice(beforeNoXcode)
          expect(afterNoXcode.some(entry => entry.command === 'xcode-select')).toBe(true)
          expect(afterNoXcode.some(entry => entry.command === 'xcrun' && entry.args[0] === 'simctl')).toBe(false)
        }),
      ),
    30_000,
  )

  it.effect(
    'lists hub simulators and completes the list with available simctl simulators',
    () =>
      scenario({}, ({ platform, commands }) =>
        Effect.gen(function* () {
          const result = yield* platform.list
          expect(result.incomplete).toBe(false)
          expect(result.detail).toBeNull()
          expect(result.devices.map(device => String(device.id)).sort()).toEqual([FAKE_IOS_DEVICE_ID, FAKE_IOS_EXTRA_ID].sort())
          const main = result.devices.find(device => String(device.id) === FAKE_IOS_DEVICE_ID)
          expect(main).toMatchObject({ platform: 'ios', name: 'iPhone 15', version: 'iOS 17.5', booted: false, physical: false })
          const extra = result.devices.find(device => String(device.id) === FAKE_IOS_EXTRA_ID)
          expect(extra).toMatchObject({ platform: 'ios', name: 'iPhone 15 Plus', version: 'iOS 17.5', booted: false, physical: false })
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'list', 'devices', '--json'])
        }),
      ),
    30_000,
  )

  it.effect(
    'keeps hub simulators and marks the list incomplete when simctl fails',
    () =>
      scenario({}, ({ platform, setBehavior }) =>
        Effect.gen(function* () {
          setBehavior([{ match: ['simctl', 'list', 'devices', '--json'], stderr: 'CoreSimulator is sad', exitCode: 2 }])
          const result = yield* platform.list
          expect(result.incomplete).toBe(true)
          expect(result.detail).toContain('Could not list iOS Simulators')
          expect(result.detail).toContain('CoreSimulator is sad')
          expect(result.devices.map(device => String(device.id))).toEqual([FAKE_IOS_DEVICE_ID])
        }),
      ),
    30_000,
  )

  it.effect(
    'attaches capture without booting when the simulator is already started',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
          const started = yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
          expect(started).toMatchObject({ id: DEVICE_ID, booted: true })
          expect(hub.requests.some(request => request.path === '/api/devices/boot')).toBe(false)
          const gridRequest = hub.requests.find(request => request.path === '/vendor/serve-sim/grid/api/start')
          expect(gridRequest?.body).toEqual({ udid: FAKE_IOS_DEVICE_ID })
        }),
      ),
    30_000,
  )

  it.effect(
    'starts a simulator through boot and grid start with explicit timeouts and actionable failures',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          const started = yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: false })
          expect(started).toMatchObject({ id: DEVICE_ID, platform: 'ios', booted: true, physical: false })
          const bootRequest = hub.requests.find(request => request.path === '/api/devices/boot')
          expect(bootRequest?.body).toEqual({ platform: 'ios', id: FAKE_IOS_DEVICE_ID })
          const gridRequest = hub.requests.find(request => request.path === '/vendor/serve-sim/grid/api/start')
          expect(gridRequest?.body).toEqual({ udid: FAKE_IOS_DEVICE_ID })

          hub.setBootFailure('No space left on device')
          const diskError = yield* Effect.flip(platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: false }))
          expect(diskError).toMatchObject({ _tag: 'DeviceBootFailed' })
          expect(diskError.message).toContain('not enough free disk space')
          expect(diskError.message).toContain('No space left on device')

          hub.setBootFailure(null)
          hub.setGridStartFailure('capture died')
          const gridError = yield* Effect.flip(platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: false }))
          expect(gridError).toMatchObject({ _tag: 'DeviceOperationFailed' })
          expect(gridError.message).toContain('capture died')
        }),
      ),
    30_000,
  )

  it.effect(
    'fails a booted device with a timeout after 130 seconds',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setBootHang(true)
          const fiber = yield* Effect.forkChild(platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: false }))
          yield* Effect.promise(() => hub.waitForRequest(request => request.path === '/api/devices/boot'))
          yield* TestClock.adjust(Duration.millis(130_001))
          const error = yield* Effect.flip(Fiber.join(fiber))
          expect(error).toMatchObject({ _tag: 'DeviceBootFailed' })
          expect(error.message).toContain('130 seconds')
        }),
      ),
    30_000,
  )

  it.effect(
    'shuts down through grid shutdown and ends our own live viewers with an end frame',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          const frames = yield* Ref.make<ReadonlyArray<LiveFrame>>([])
          const sawDecoder = yield* Deferred.make<void>()
          const fiber = yield* Effect.forkChild(
            Stream.runForEach(platform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'v1' }), frame =>
              Effect.gen(function* () {
                yield* Ref.update(frames, current => [...current, frame])
                if (frame._tag === 'decoder') {
                  yield* Deferred.succeed(sawDecoder, undefined).pipe(Effect.ignore)
                }
              }),
            ),
          )
          yield* Effect.promise(() => hub.waitForRequest(request => request.path.endsWith('/stream.avcc')))
          yield* Effect.promise(() => hub.waitForOpenStreamCount(1))
          yield* Deferred.await(sawDecoder)
          yield* platform.shutDown(DEVICE_ID)
          yield* Fiber.join(fiber)
          const captured = yield* Ref.get(frames)
          const last = captured.at(-1)
          expect(last).toMatchObject({ _tag: 'end', reason: 'device-closed' })
          expect(captured.some(frame => frame._tag === 'decoder')).toBe(true)
          yield* Effect.promise(() => hub.waitForOpenStreamCount(0))
          const shutdownRequest = hub.requests.find(request => request.path === '/vendor/serve-sim/grid/api/shutdown')
          expect(shutdownRequest?.body).toEqual({ udid: FAKE_IOS_DEVICE_ID })
        }),
      ),
    30_000,
  )

  it.effect(
    'treats an already off simulator as shut down and refuses one that stayed booted',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setShutdownFailure('no capture session')
          yield* platform.shutDown(DEVICE_ID)
          expect(hub.requests.some(request => request.path === '/vendor/serve-sim/grid/api/shutdown')).toBe(true)
          expect(hub.requests.filter(request => request.path === '/api/devices').length).toBeGreaterThanOrEqual(1)

          hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
          const error = yield* Effect.flip(platform.shutDown(DEVICE_ID))
          expect(error).toMatchObject({ _tag: 'DeviceOperationFailed' })
          expect(error.message).toContain('still running')
        }),
      ),
    30_000,
  )

  it.effect(
    'translates the generated AVCC sample into our live frames, with repeated decoders and complete PNG screenshots',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          const frames = yield* collectLive(platform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'v1' }), 11)
          yield* Effect.promise(() => hub.waitForOpenStreamCount(0))
          expect(frames.map(frame => frame._tag)).toEqual(['screen', 'jpeg', 'decoder', 'key', 'decoder', 'key', 'delta', 'delta', 'delta', 'delta', 'delta'])
          expect(frames[0]).toMatchObject({
            _tag: 'screen',
            screen: {
              width: RAW_PICTURE.width,
              height: RAW_PICTURE.height,
              orientation: 'portrait',
              quarterTurns: 0,
              inputAvailable: true,
              inputUnavailableReason: null,
            },
          })
          const jpeg = frames[1]
          expect(jpeg?._tag === 'jpeg' && jpeg.payload.length).toBe(14_419)
          expect(jpeg?._tag === 'jpeg' && jpeg.payload[0]).toBe(0xff)
          const firstDecoder = frames[2]
          expect(firstDecoder).toMatchObject({
            _tag: 'decoder',
            decoder: {
              codec: 'avc1.42c01e',
              description: Buffer.from('0142c01effe1001d6742c01ed903c107bf011000000300100000030140f162e4800000000101000868cb83cb20000001', 'hex').toString(
                'base64',
              ),
            },
          })
          const secondDecoder = frames[4]
          expect(secondDecoder).toMatchObject({
            _tag: 'decoder',
            decoder: {
              codec: 'avc1.4d401f',
              description: Buffer.from('014d401fffe1001d674d401fd903c107bf011000000300100000030140f18324800000000101000868ebc3cb20000001', 'hex').toString(
                'base64',
              ),
            },
          })
          expect(firstDecoder).not.toEqual(secondDecoder)
          const firstKey = frames[3]
          expect(firstKey?._tag === 'key' && firstKey.payload.length).toBe(3768)
          const secondKey = frames[5]
          expect(secondKey?._tag === 'key' && secondKey.payload.length).toBe(3339)
          const firstDelta = frames[6]
          expect(firstDelta?._tag === 'delta' && firstDelta.payload.length).toBe(287)
          expect(STILL_JPEG.length).toBe(13_833)

          const screenshot = platform.screenshot
          const png = yield* screenshot(DEVICE_ID)
          expect(Buffer.from(png).equals(SCREENSHOT_PNG)).toBe(true)
          expect(parsePng(png)).toEqual(SCREENSHOT_SIZE)

          hub.setScreenshotBody(SCREENSHOT_PNG.subarray(0, SCREENSHOT_PNG.length - 4))
          const badPng = yield* Effect.flip(screenshot(DEVICE_ID))
          expect(badPng).toMatchObject({ _tag: 'DeviceOperationFailed' })
          expect(badPng.message).toContain('not a complete PNG')

          hub.setScreenshotBody(null)
          hub.setScreenshotFailure('capture failed')
          const failed = yield* Effect.flip(screenshot(DEVICE_ID))
          expect(failed).toMatchObject({ _tag: 'DeviceOperationFailed' })
          expect(failed.message).toContain('capture failed')
        }),
      ),
    30_000,
  )

  it.effect(
    'offers complete MJPEG frames and keeps two viewers independent',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          const jpegFrames = yield* collectLive(platform.liveFrames({ deviceId: DEVICE_ID, media: 'jpeg', viewerId: 'jpeg-viewer' }), 3)
          yield* Effect.promise(() => hub.waitForOpenStreamCount(0))
          expect(jpegFrames.map(frame => frame._tag)).toEqual(['screen', 'jpeg', 'jpeg'])
          for (const frame of jpegFrames.slice(1)) {
            if (frame._tag === 'jpeg') {
              expect(Buffer.from(frame.payload).equals(STILL_JPEG)).toBe(true)
            }
          }

          const fiberB = yield* Effect.forkChild(Stream.runCollect(Stream.take(platform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'B' }), 8)))
          const framesA = yield* collectLive(platform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'A' }), 3)
          const framesB = Array.from(yield* Fiber.join(fiberB))
          expect(framesA.map(frame => frame._tag)).toEqual(['screen', 'jpeg', 'decoder'])
          expect(framesB).toHaveLength(8)
          expect(framesB.some(frame => frame._tag === 'key')).toBe(true)
          yield* Effect.promise(() => hub.waitForOpenStreamCount(0))
        }),
      ),
    30_000,
  )

  it.effect(
    'emits screen updates from the observed orientation, never the requested one',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          const screens = yield* Ref.make<ReadonlyArray<LiveFrame>>([])
          const firstScreen = yield* Deferred.make<void>()
          const secondScreen = yield* Deferred.make<void>()
          const fiber = yield* Effect.forkChild(
            Stream.runForEach(platform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'v' }), frame =>
              Effect.gen(function* () {
                if (frame._tag !== 'screen') {
                  return
                }
                const next = yield* Ref.updateAndGet(screens, current => [...current, frame])
                if (next.length >= 1) {
                  yield* Deferred.succeed(firstScreen, undefined).pipe(Effect.ignore)
                }
                if (next.length >= 2) {
                  yield* Deferred.succeed(secondScreen, undefined).pipe(Effect.ignore)
                }
              }),
            ),
          )
          yield* Effect.promise(() => hub.waitForRequest(request => request.path.endsWith('/stream.avcc')))
          yield* Deferred.await(firstScreen)
          yield* Effect.promise(() => hub.waitForWsOpenCount(1))
          hub.sendConfigMessage({ orientation: 'portrait_upside_down', screenOrientation: 'portrait' })
          hub.sendConfigMessage({ orientation: 'portrait', screenOrientation: 'landscape_left' })
          yield* Deferred.await(secondScreen)
          const captured = yield* Ref.get(screens)
          expect(captured).toHaveLength(2)
          expect(captured[0]).toMatchObject({ _tag: 'screen', screen: { orientation: 'portrait', quarterTurns: 0 } })
          expect(captured[1]).toMatchObject({ _tag: 'screen', screen: { orientation: 'landscape_left', quarterTurns: 1 } })
          yield* Fiber.interrupt(fiber)
          yield* Effect.promise(() => hub.waitForOpenStreamCount(0))
        }),
      ),
    30_000,
  )

  it.effect(
    'translates input batches with rotation undone, bottom edge only for swipes, repeated keys and silent text',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setConfig({ screenOrientation: 'landscape_left', orientation: 'landscape_left' })
          yield* platform.input(DEVICE_ID, [
            { _tag: 'pointer', action: 'begin', x: 0.2, y: 0.99 },
            { _tag: 'pointer', action: 'move', x: 0.2, y: 0.5 },
            { _tag: 'pointer', action: 'end', x: 0.2, y: 0.5 },
          ])
          yield* Effect.promise(() => hub.waitForWsMessageCount(3))
          expect(hub.wsMessages.slice(0, 3).map(message => [message.tag, message.payload])).toEqual([
            [3, { type: 'begin', x: 0.99, y: 0.8, edge: 4 }],
            [3, { type: 'move', x: 0.5, y: 0.8, edge: 4 }],
            [3, { type: 'end', x: 0.5, y: 0.8, edge: 4 }],
          ])

          const before = hub.wsMessages.length
          yield* platform.input(DEVICE_ID, [{ _tag: 'text', text: 'hello paste' }])
          expect(hub.wsMessages.length).toBe(before)

          yield* platform.input(DEVICE_ID, [
            { _tag: 'key', action: 'down', code: 'KeyB', key: 'b', modifiers: { alt: false, ctrl: false, meta: false, shift: false } },
          ])
          yield* platform.input(DEVICE_ID, [
            { _tag: 'key', action: 'down', code: 'KeyB', key: 'b', modifiers: { alt: false, ctrl: false, meta: false, shift: true } },
          ])
          yield* Effect.promise(() => hub.waitForWsMessageCount(before + 3))
          expect(hub.wsMessages.slice(before).map(message => [message.tag, message.payload])).toEqual([
            [6, { type: 'down', usage: 0x05, key: 'b' }],
            [6, { type: 'up', usage: 0x05 }],
            [6, { type: 'down', usage: 0x05, key: 'b', shifted: true }],
          ])

          const homeBefore = hub.wsMessages.length
          yield* platform.input(DEVICE_ID, [{ _tag: 'button', button: 'home' }])
          yield* Effect.promise(() => hub.waitForWsMessageCount(homeBefore + 1))
          expect(hub.wsMessages[homeBefore]).toMatchObject({ tag: 4, payload: { button: 'home' } })

          for (const button of ['recents', 'power', 'back'] as const) {
            const error = yield* Effect.flip(platform.input(DEVICE_ID, [{ _tag: 'button', button }]))
            expect(error).toMatchObject({ _tag: 'DeviceActionUnavailable' })
          }

          const rotateBefore = hub.wsMessages.length
          for (let index = 0; index < 4; index += 1) {
            yield* platform.input(DEVICE_ID, [{ _tag: 'rotate' }])
          }
          yield* Effect.promise(() => hub.waitForWsMessageCount(rotateBefore + 4))
          expect(hub.wsMessages.slice(rotateBefore).map(message => message.payload)).toEqual([
            { orientation: 'portrait_upside_down' },
            { orientation: 'landscape_right' },
            { orientation: 'portrait' },
            { orientation: 'landscape_left' },
          ])
        }),
      ),
    30_000,
  )

  it.effect(
    'treats a bottom-strip tap as a tap with no edge',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          yield* platform.input(DEVICE_ID, [
            { _tag: 'pointer', action: 'begin', x: 0.5, y: 0.99 },
            { _tag: 'pointer', action: 'end', x: 0.5, y: 0.99 },
          ])
          yield* Effect.promise(() => hub.waitForWsMessageCount(2))
          expect(hub.wsMessages.slice(0, 2).map(message => message.payload)).toEqual([
            { type: 'begin', x: 0.5, y: 0.99 },
            { type: 'end', x: 0.5, y: 0.99 },
          ])
        }),
      ),
    30_000,
  )

  it.effect(
    'reads detail and runs every iOS typed action with argument lists never a shell',
    () =>
      scenario({}, ({ hub, platform, setBehavior, commands }) =>
        Effect.gen(function* () {
          const statusJson = JSON.stringify({
            'reduce-motion': 'on',
            'reduce-transparency': 'off',
            'show-borders': 'on',
            voiceover: 'off',
            'liquid-glass': 'tinted',
            'color-filter': 'grayscale',
          })
          setBehavior([
            { match: ['simctl', 'ui', FAKE_IOS_DEVICE_ID, 'appearance'], stdout: 'dark\n' },
            { match: ['simctl', 'ui', FAKE_IOS_DEVICE_ID, 'content_size'], stdout: 'large\n' },
            { match: ['simctl', 'ui', FAKE_IOS_DEVICE_ID, 'increase_contrast'], stdout: 'enabled\n' },
            { match: ['simctl', 'spawn', FAKE_IOS_DEVICE_ID, AX_SETTINGS, 'status'], stdout: statusJson },
          ])
          const detail = yield* platform.detail(DEVICE_ID)
          expect(detail).toMatchObject({
            deviceId: DEVICE_ID,
            platform: 'ios',
            foregroundApp: null,
            appearance: 'dark',
            textSize: 'default',
            reduceMotion: true,
            increaseContrast: true,
            reduceTransparency: false,
            showBorders: true,
            voiceOver: false,
            networkEnabled: null,
            liquidGlass: 'tinted',
            colorFilter: 'grayscale',
            orientation: 'portrait',
            location: null,
          })

          const appearance = yield* platform.action(DEVICE_ID, { _tag: 'setAppearance', value: 'light' })
          expect(appearance.appearance).toBe('dark')
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'ui', FAKE_IOS_DEVICE_ID, 'appearance', 'light'])

          for (const [value, category] of [
            ['small', 'small'],
            ['default', 'large'],
            ['large', 'extra-extra-large'],
            ['extra-large', 'accessibility-large'],
          ] as const) {
            yield* platform.action(DEVICE_ID, { _tag: 'setTextSize', value })
            expect(xcrunArgs(commands())).toContainEqual(['simctl', 'ui', FAKE_IOS_DEVICE_ID, 'content_size', category])
          }

          yield* platform.action(DEVICE_ID, { _tag: 'setToggle', setting: 'reduceMotion', value: true })
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'spawn', FAKE_IOS_DEVICE_ID, AX_SETTINGS, 'set', 'reduce-motion', 'on'])
          yield* platform.action(DEVICE_ID, { _tag: 'setToggle', setting: 'increaseContrast', value: false })
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'ui', FAKE_IOS_DEVICE_ID, 'increase_contrast', 'disabled'])

          yield* platform.action(DEVICE_ID, { _tag: 'setLiquidGlass', value: 'clear' })
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'spawn', FAKE_IOS_DEVICE_ID, AX_SETTINGS, 'set', 'liquid-glass', 'clear'])
          yield* platform.action(DEVICE_ID, { _tag: 'setColorFilter', value: 'red-green' })
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'spawn', FAKE_IOS_DEVICE_ID, AX_SETTINGS, 'set', 'color-filter', 'red-green'])

          yield* platform.action(DEVICE_ID, { _tag: 'setLocation', latitude: 37.7749, longitude: -122.4194 })
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'location', FAKE_IOS_DEVICE_ID, 'set', '37.7749,-122.4194'])
          yield* platform.action(DEVICE_ID, { _tag: 'clearLocation' })
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'location', FAKE_IOS_DEVICE_ID, 'clear'])

          const trickyApp = `com.test; echo pwn ' " $(whoami)`
          yield* platform.action(DEVICE_ID, { _tag: 'setPermission', appId: trickyApp, permission: 'microphone', decision: 'grant' })
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'privacy', FAKE_IOS_DEVICE_ID, 'grant', 'microphone', trickyApp])
          yield* platform.action(DEVICE_ID, { _tag: 'setPermission', appId: trickyApp, permission: 'camera', decision: 'grant' })
          expect(commands()).toContainEqual({
            command: 'node',
            args: [SERVE_SIM_CLI, 'permissions', 'grant', 'camera', trickyApp, '-d', FAKE_IOS_DEVICE_ID],
            stdin: '',
            secretSeen: false,
          })
          expect(xcrunArgs(commands())).not.toContainEqual(['simctl', 'privacy', FAKE_IOS_DEVICE_ID, 'grant', 'camera', trickyApp])
          yield* platform.action(DEVICE_ID, { _tag: 'setPermission', appId: trickyApp, permission: 'faceid', decision: 'revoke' })
          expect(commands()).toContainEqual({
            command: 'node',
            args: [SERVE_SIM_CLI, 'permissions', 'revoke', 'faceid', trickyApp, '-d', FAKE_IOS_DEVICE_ID],
            stdin: '',
            secretSeen: false,
          })
          yield* platform.action(DEVICE_ID, { _tag: 'setPermission', appId: trickyApp, permission: 'notifications', decision: 'reset' })
          expect(commands()).toContainEqual({
            command: 'node',
            args: [SERVE_SIM_CLI, 'permissions', 'reset', 'notifications', trickyApp, '-d', FAKE_IOS_DEVICE_ID],
            stdin: '',
            secretSeen: false,
          })

          const url = `https://example.com/?q=$(whoami)&b='x y'`
          yield* platform.action(DEVICE_ID, { _tag: 'openUrl', url })
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'openurl', FAKE_IOS_DEVICE_ID, url])
          yield* platform.action(DEVICE_ID, { _tag: 'launchApp', appId: trickyApp })
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'launch', FAKE_IOS_DEVICE_ID, trickyApp])
          yield* platform.action(DEVICE_ID, { _tag: 'terminateApp', appId: trickyApp })
          expect(xcrunArgs(commands())).toContainEqual(['simctl', 'terminate', FAKE_IOS_DEVICE_ID, trickyApp])

          yield* platform.action(DEVICE_ID, { _tag: 'sendPush', appId: trickyApp, payload: 'Hello' })
          expect(commands()).toContainEqual({
            command: 'xcrun',
            args: ['simctl', 'push', FAKE_IOS_DEVICE_ID, trickyApp, '-'],
            stdin: JSON.stringify({ aps: { alert: 'Hello' } }),
            secretSeen: false,
          })
          yield* platform.action(DEVICE_ID, { _tag: 'sendPush', appId: trickyApp, payload: { aps: { badge: 2 } } })
          expect(commands()).toContainEqual({
            command: 'xcrun',
            args: ['simctl', 'push', FAKE_IOS_DEVICE_ID, trickyApp, '-'],
            stdin: JSON.stringify({ aps: { badge: 2 } }),
            secretSeen: false,
          })

          const beforeHinge = hub.wsMessages.length
          yield* platform.action(DEVICE_ID, { _tag: 'setDuoFoldShape', shape: 'book' })
          yield* platform.action(DEVICE_ID, { _tag: 'setDuoStance', stance: 'tent' })
          yield* Effect.promise(() => hub.waitForWsMessageCount(beforeHinge + 2))
          const hingeMessages = hub.wsMessages.slice(beforeHinge)
          expect(hingeMessages).toHaveLength(2)
          expect(hingeMessages[0]).toMatchObject({ tag: 16, payload: { command: { control: 'pose', value: 'book' } } })
          expect(hingeMessages[1]).toMatchObject({ tag: 16, payload: { command: { control: 'pose', value: 'tent' } } })
          hub.setHingeReply({ ok: false, error: 'Hinge unavailable' })
          const hingeError = yield* Effect.flip(platform.action(DEVICE_ID, { _tag: 'setDuoFoldShape', shape: 'closed' }))
          expect(hingeError).toMatchObject({ _tag: 'DeviceActionUnavailable' })
          expect(hingeError.message).toContain('Hinge unavailable')

          for (const action of [
            { _tag: 'shake' as const },
            { _tag: 'setOrientation' as const, value: 'portrait' as const },
            { _tag: 'setFoldPosture' as const, posture: 'open' as const },
          ]) {
            const error = yield* Effect.flip(platform.action(DEVICE_ID, action))
            expect(error).toMatchObject({ _tag: 'DeviceActionUnavailable' })
            expect(error.message).toContain('is not supported on iOS')
          }
          const networkError = yield* Effect.flip(platform.action(DEVICE_ID, { _tag: 'setToggle', setting: 'networkEnabled', value: true }))
          expect(networkError).toMatchObject({ _tag: 'DeviceActionUnavailable' })
        }),
      ),
    30_000,
  )

  it.effect(
    'answers a typed unavailable when the settings helper or serve-sim CLI is missing',
    () =>
      scenario({ noHubEntry: true }, ({ platform }) =>
        Effect.gen(function* () {
          const toggleError = yield* Effect.flip(platform.action(DEVICE_ID, { _tag: 'setToggle', setting: 'reduceMotion', value: true }))
          expect(toggleError).toMatchObject({ _tag: 'DeviceActionUnavailable' })
          expect(toggleError.message).toContain('requires a helper missing from this install')
          const permissionError = yield* Effect.flip(
            platform.action(DEVICE_ID, { _tag: 'setPermission', appId: 'com.example.app', permission: 'notifications', decision: 'grant' }),
          )
          expect(permissionError).toMatchObject({ _tag: 'DeviceActionUnavailable' })
          expect(permissionError.message).toContain('requires a helper missing from this install')
          const detail = yield* platform.detail(DEVICE_ID)
          expect(detail.reduceMotion).toBeNull()
          expect(detail.liquidGlass).toBeNull()
        }),
      ),
    30_000,
  )

  it.effect(
    'reads accessibility snapshots and reports unavailable states',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          const snapshot = yield* platform.accessibility(DEVICE_ID)
          expect(snapshot.screen).toEqual({ width: 390, height: 844 })
          expect(snapshot.elements).toEqual([
            {
              id: 'settings-title',
              label: 'Settings',
              role: 'heading',
              value: null,
              enabled: true,
              frame: { x: 0.1, y: 0.1, width: 0.8, height: 0.05 },
            },
            {
              id: '0/2',
              label: 'General',
              role: 'button',
              value: 'open',
              enabled: false,
              frame: { x: 0, y: 0, width: 1, height: 1 },
            },
          ])
          hub.setAxFailure('accessibility server sleeping')
          const error = yield* Effect.flip(platform.accessibility(DEVICE_ID))
          expect(error).toMatchObject({ _tag: 'DeviceOperationFailed' })
          expect(error.message).toContain('accessibility server sleeping')
        }),
      ),
    30_000,
  )

  it.effect(
    'streams the newest 100 event log entries and then incremental events',
    () =>
      scenario(
        {
          hub: {
            initialEventLog: Array.from({ length: 105 }, (_, index) => ({
              id: index + 1,
              timestamp: 1000 + index,
              summary: `event ${index}`,
            })),
          },
        },
        ({ platform }) =>
          Effect.gen(function* () {
            const entries = Array.from(yield* Stream.runCollect(Stream.take(platform.eventLog(DEVICE_ID), 100)))
            expect(entries).toHaveLength(100)
            expect(entries[0]).toEqual({ at: 1005, summary: 'event 5' })
            expect(entries[99]).toEqual({ at: 1104, summary: 'event 104' })
          }),
      ),
    30_000,
  )

  it.effect(
    'appends a new event log entry',
    () =>
      scenario(
        {
          hub: {
            initialEventLog: [{ id: 1, timestamp: 1000, summary: 'first' }],
          },
        },
        ({ hub, platform }) =>
          Effect.gen(function* () {
            const logFiber = yield* Effect.forkChild(Stream.runCollect(Stream.take(platform.eventLog(DEVICE_ID), 2)))
            yield* Effect.promise(() => hub.waitForSseCount(1))
            hub.sendEventLogEvent({ timestamp: 2000, kind: 'tap', action: 'begin' })
            const logEntries = Array.from(yield* Fiber.join(logFiber))
            expect(logEntries).toEqual([
              { at: 1000, summary: 'first' },
              { at: 2000, summary: 'tap begin' },
            ])
          }),
      ),
    30_000,
  )

  it.effect(
    'keeps a cold capture alive with one still first and adds the screen once dimensions arrive',
    () =>
      scenario({ hub: { config: { width: 0, height: 0 } } }, ({ hub, platform }) =>
        Effect.gen(function* () {
          const kinds = yield* Ref.make<ReadonlyArray<string>>([])
          const sawJpeg = yield* Deferred.make<void>()
          const sawScreen = yield* Deferred.make<void>()
          const fiber = yield* Effect.forkChild(
            Stream.runForEach(platform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'cold' }), frame =>
              Effect.gen(function* () {
                yield* Ref.update(kinds, current => [...current, frame._tag])
                if (frame._tag === 'jpeg') {
                  yield* Deferred.succeed(sawJpeg, undefined).pipe(Effect.ignore)
                }
                if (frame._tag === 'screen') {
                  yield* Deferred.succeed(sawScreen, undefined).pipe(Effect.ignore)
                }
              }),
            ),
          )
          yield* Effect.promise(() => hub.waitForRequest(request => request.path.endsWith('/stream.avcc')))
          yield* Deferred.await(sawJpeg)
          const before = yield* Ref.get(kinds)
          expect(before[0]).toBe('jpeg')
          expect(before).not.toContain('screen')
          yield* Effect.promise(() => hub.waitForWsOpenCount(1))
          hub.sendConfigMessage({ width: RAW_PICTURE.width, height: RAW_PICTURE.height, orientation: 'portrait', screenOrientation: 'portrait' })
          yield* Deferred.await(sawScreen)
          const after = yield* Ref.get(kinds)
          expect(after).toContain('screen')
          expect(after.indexOf('screen')).toBeGreaterThan(after.indexOf('jpeg'))
          yield* Fiber.interrupt(fiber)
          yield* Effect.promise(() => hub.waitForOpenStreamCount(0))
        }),
      ),
    30_000,
  )

  it.effect(
    'fails a live stream with the real error instead of ending quietly',
    () =>
      scenario({}, ({ hub, binDir }) =>
        Effect.gen(function* () {
          const base = createLoopbackHub(hub.baseUrl)
          const brokenHub = {
            ...base,
            openStream: (request: HubRequest) =>
              request.path.includes('stream.avcc')
                ? Effect.succeed({
                    status: 200,
                    contentType: null,
                    chunks: Stream.fail(new DeviceOperationFailed({ message: 'stream broke' })),
                  })
                : base.openStream(request),
          }
          const broken = yield* makeDevicePlatformIos(brokenHub, { platform: 'darwin', env: { PATH: binDir } })
          const error = yield* Effect.flip(Stream.runCollect(broken.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'broken' })))
          expect(error).toMatchObject({ _tag: 'DeviceOperationFailed', message: 'stream broke' })
        }),
      ),
    30_000,
  )

  it.effect(
    'keeps every call on the short list and every device call names this simulator',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          expect((yield* platform.availability).available).toBe(true)
          yield* platform.list
          yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: false })
          yield* platform.detail(DEVICE_ID)
          yield* platform.action(DEVICE_ID, { _tag: 'setAppearance', value: 'dark' })
          const screenshot = platform.screenshot
          yield* screenshot(DEVICE_ID)
          yield* platform.accessibility(DEVICE_ID)
          yield* Stream.runCollect(Stream.take(platform.eventLog(DEVICE_ID), 1))
          yield* Stream.runCollect(Stream.take(platform.foregroundApp(DEVICE_ID), 1))
          yield* collectLive(platform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'short-list' }), 3)
          yield* platform.input(DEVICE_ID, [{ _tag: 'text', text: 'ignored' }])
          yield* platform.shutDown(DEVICE_ID)
          expect(hub.violations).toEqual([])
          const paths = new Set(hub.requests.map(request => request.path))
          expect(paths.has('/vendor/serve-sim/')).toBe(false)
          expect(
            [...paths].every(
              path =>
                path === '/api/devices' ||
                path.includes(FAKE_IOS_DEVICE_ID) ||
                path === '/api/devices/boot' ||
                path === '/vendor/serve-sim/grid/api/start' ||
                path === '/vendor/serve-sim/grid/api/shutdown' ||
                path === '/vendor/serve-sim/helper/ws' ||
                path === '/vendor/serve-sim/api/screenshot' ||
                path === '/vendor/serve-sim/appstate' ||
                path === '/vendor/serve-sim/api/event-log/events',
            ),
          ).toBe(true)
        }),
      ),
    30_000,
  )

  it.effect(
    'follows foreground app changes',
    () =>
      scenario(
        {
          hub: {
            initialAppState: { bundleId: 'com.apple.Preferences', pid: 123 },
          },
        },
        ({ hub, platform }) =>
          Effect.gen(function* () {
            const appFiber = yield* Effect.forkChild(Stream.runCollect(Stream.take(platform.foregroundApp(DEVICE_ID), 2)))
            yield* Effect.promise(() => hub.waitForSseCount(1))
            hub.sendAppState({ bundleId: 'com.apple.mobilesafari', pid: 456 })
            const apps = Array.from(yield* Fiber.join(appFiber))
            expect(apps).toEqual([{ appId: 'com.apple.Preferences' }, { appId: 'com.apple.mobilesafari' }])
          }),
      ),
    30_000,
  )
  it.effect(
    'ends a naturally finished hub stream with stream-failed',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          const frames = yield* Ref.make<ReadonlyArray<LiveFrame>>([])
          const fiber = yield* Effect.forkChild(
            Stream.runForEach(platform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'natural-end' }), frame =>
              Ref.update(frames, current => [...current, frame]),
            ),
          )
          yield* Effect.promise(() => hub.waitForOpenStreamCount(1))
          hub.endStreams()
          yield* Fiber.join(fiber)
          const captured = yield* Ref.get(frames)
          expect(captured.at(-1)).toMatchObject({ _tag: 'end', reason: 'stream-failed' })
        }),
      ),
    30_000,
  )

  it.effect(
    'passes only an allow-listed environment to xcrun and node',
    () =>
      scenario({}, ({ platform, commands }) =>
        Effect.gen(function* () {
          yield* platform.action(DEVICE_ID, {
            _tag: 'setPermission',
            appId: 'com.example.app',
            permission: 'notifications',
            decision: 'grant',
          })
          const log = commands()
          expect(log.some(entry => entry.command === 'node')).toBe(true)
          expect(log.some(entry => entry.command === 'xcrun')).toBe(true)
          expect(log.every(entry => entry.secretSeen === false)).toBe(true)
        }),
      ),
    30_000,
  )

  it.effect(
    'reopens the orientation socket after a failed open or a drop, and closes it when the last viewer leaves',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setWsReject(true)
          const screens = yield* Ref.make<ReadonlyArray<LiveFrame>>([])
          const sawLeft = yield* Deferred.make<void>()
          const sawRight = yield* Deferred.make<void>()
          const fiber = yield* Effect.forkChild(
            Stream.runForEach(platform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'reconnect' }), frame =>
              Effect.gen(function* () {
                if (frame._tag !== 'screen') {
                  return
                }
                const next = yield* Ref.updateAndGet(screens, current => [...current, frame])
                if (next.some(item => item._tag === 'screen' && item.screen.orientation === 'landscape_left')) {
                  yield* Deferred.succeed(sawLeft, undefined).pipe(Effect.ignore)
                }
                if (next.some(item => item._tag === 'screen' && item.screen.orientation === 'landscape_right')) {
                  yield* Deferred.succeed(sawRight, undefined).pipe(Effect.ignore)
                }
              }),
            ),
          )
          yield* Effect.promise(() => hub.waitForWsAttempts(1))
          hub.setWsReject(false)
          expect(yield* advanceUntil(() => hub.wsOpenCount() >= 1)).toBe(true)
          hub.sendConfigMessage({ orientation: 'portrait', screenOrientation: 'landscape_left' })
          yield* Deferred.await(sawLeft)

          hub.dropWsSockets()
          expect(yield* advanceUntil(() => hub.wsOpenCount() === 0, 10, 50)).toBe(true)
          expect(yield* advanceUntil(() => hub.wsOpenCount() >= 1)).toBe(true)
          hub.sendConfigMessage({ orientation: 'portrait', screenOrientation: 'landscape_right' })
          yield* Deferred.await(sawRight)

          yield* Fiber.interrupt(fiber)
          expect(yield* advanceUntil(() => hub.wsOpenCount() === 0, 20, 50)).toBe(true)
        }),
      ),
    30_000,
  )

  it.effect(
    'drops the runtime record at shutdown so the next open starts fresh',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          yield* platform.input(DEVICE_ID, [{ _tag: 'rotate' }])
          yield* Effect.promise(() => hub.waitForWsMessageCount(1))
          yield* platform.shutDown(DEVICE_ID)
          yield* platform.input(DEVICE_ID, [{ _tag: 'rotate' }])
          yield* Effect.promise(() => hub.waitForWsMessageCount(2))
          expect(hub.wsMessages.slice(0, 2).map(message => message.payload)).toEqual([{ orientation: 'landscape_left' }, { orientation: 'landscape_left' }])
        }),
      ),
    30_000,
  )

  it.effect(
    'serializes concurrent input batches for the same device',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          const keyDown = {
            _tag: 'key' as const,
            action: 'down' as const,
            code: 'KeyA',
            key: 'a',
            modifiers: { alt: false, ctrl: false, meta: false, shift: false },
          }
          yield* Effect.all([platform.input(DEVICE_ID, [keyDown]), platform.input(DEVICE_ID, [keyDown])], { concurrency: 'unbounded' })
          expect(yield* waitForWsMessages(hub, 3)).toBe(true)
          expect(hub.wsMessages).toHaveLength(3)
          expect(hub.wsMessages.map(message => message.payload)).toEqual([
            { type: 'down', usage: 0x04, key: 'a' },
            { type: 'up', usage: 0x04 },
            { type: 'down', usage: 0x04, key: 'a' },
          ])
        }),
      ),
    30_000,
  )

  it.effect(
    'returns the observed orientation in detail and rotates from it when nothing was requested yet',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setConfig({ screenOrientation: 'landscape_right', orientation: 'landscape_right' })
          const detail = yield* platform.detail(DEVICE_ID)
          expect(detail.orientation).toBe('landscape_right')
          expect(detail.location).toBeNull()
          expect(detail.fold).toEqual({ shape: null, stance: null, posture: null })
          yield* platform.input(DEVICE_ID, [{ _tag: 'rotate' }])
          yield* Effect.promise(() => hub.waitForWsMessageCount(1))
          expect(hub.wsMessages[0]?.payload).toEqual({ orientation: 'portrait' })
        }),
      ),
    30_000,
  )

  it.effect(
    'ends a slow viewer stream with stream-failed when its queue overflows, without touching another viewer, and lets it reconnect',
    () =>
      scenario({}, ({ hub, binDir }) =>
        Effect.gen(function* () {
          const marks = yield* Deferred.make<void>()
          const gate = yield* Deferred.make<void>()
          const decoderPayload = Uint8Array.of(1, 0x42, 0xc0, 0x1e)
          const records = [
            avccRecord(1, decoderPayload),
            ...Array.from({ length: 20 }, (_, index) => avccRecord(3, Uint8Array.of(index + 1))),
            avccRecord(2, Uint8Array.of(9, 9, 9)),
            avccRecord(3, Uint8Array.of(7)),
          ]
          const combined = Buffer.concat(records.map(record => Buffer.from(record)))
          let streamsOpened = 0
          const base = createLoopbackHub(hub.baseUrl)
          const customHub = {
            ...base,
            openStream: (request: HubRequest) =>
              request.path.includes('/stream.avcc')
                ? Effect.suspend(() => {
                    streamsOpened += 1
                    if (streamsOpened === 1) {
                      const chunks = Stream.concat(
                        Stream.fromArray([new Uint8Array(combined)]),
                        Stream.fromEffect(Deferred.succeed(marks, undefined).pipe(Effect.as(new Uint8Array()))),
                      )
                      return Effect.succeed({ status: 200, contentType: null, chunks })
                    }
                    return Effect.succeed({
                      status: 200,
                      contentType: null,
                      chunks: Stream.fromArray([new Uint8Array(combined)]),
                    })
                  })
                : base.openStream(request),
          }
          const customPlatform = yield* makeDevicePlatformIos(customHub, { platform: 'darwin', env: { PATH: binDir } })
          const frames = yield* Ref.make<ReadonlyArray<LiveFrame>>([])
          const slow = yield* Effect.forkChild(
            Stream.runForEach(customPlatform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'slow' }), frame =>
              Effect.gen(function* () {
                yield* Ref.update(frames, current => [...current, frame])
                if (frame._tag === 'screen') {
                  yield* Deferred.await(gate)
                }
              }),
            ),
          )
          yield* Deferred.await(marks)
          const fast = yield* collectLive(customPlatform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'fast' }), 3)
          expect(fast.map(frame => frame._tag)).toEqual(['screen', 'decoder', 'delta'])
          yield* Deferred.succeed(gate, undefined)
          yield* Fiber.join(slow)
          const captured = yield* Ref.get(frames)
          const deltas = captured.filter(frame => frame._tag === 'delta')
          expect(captured.some(frame => frame._tag === 'decoder')).toBe(true)
          expect(captured.some(frame => frame._tag === 'key')).toBe(false)
          expect(deltas.length).toBeLessThanOrEqual(8)
          expect(captured.at(-1)).toMatchObject({ _tag: 'end', reason: 'stream-failed' })

          const reconnected = yield* collectLive(customPlatform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'slow-again' }), 3)
          expect(reconnected.map(frame => frame._tag)).toEqual(['screen', 'decoder', 'delta'])
        }),
      ),
    30_000,
  )

  it.effect(
    'refuses an AVCC record whose announced length is above the frame limit',
    () =>
      scenario({}, ({ hub, binDir }) =>
        Effect.gen(function* () {
          const opened = yield* Deferred.make<void>()
          const giant = Buffer.alloc(5)
          giant.writeUInt32BE(LIVE_FRAME_MAX_BYTES + 1, 0)
          giant[4] = 1
          const chunks = Stream.concat(
            Stream.fromEffect(Deferred.succeed(opened, undefined).pipe(Effect.as(new Uint8Array()))),
            Stream.concat(Stream.fromArray([new Uint8Array(giant)]), Stream.never),
          )
          const base = createLoopbackHub(hub.baseUrl)
          const customHub = {
            ...base,
            openStream: (request: HubRequest) =>
              request.path.includes('/stream.avcc') ? Effect.succeed({ status: 200, contentType: null, chunks }) : base.openStream(request),
          }
          const customPlatform = yield* makeDevicePlatformIos(customHub, { platform: 'darwin', env: { PATH: binDir } })
          const fiber = yield* Effect.forkChild(
            Effect.timeoutOption(
              Effect.flip(Stream.runCollect(customPlatform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'huge' }))),
              Duration.millis(1000),
            ),
          )
          yield* Deferred.await(opened)
          yield* TestClock.adjust(Duration.millis(1001))
          const outcome = yield* Fiber.join(fiber)
          expect(Option.isSome(outcome)).toBe(true)
          if (Option.isSome(outcome)) {
            expect(outcome.value).toMatchObject({ _tag: 'DeviceOperationFailed' })
            expect(outcome.value.message).toContain('limit')
          }
        }),
      ),
    30_000,
  )

  it.effect(
    'reads the simulator keyboard layout once when its session opens and types with the French layout',
    () => {
      const layout = layoutRunner({ keyboards: { stdout: '(\n    "fr_FR@hw=French;sw=AZERTY"\n)\n' } })
      return scenario({ platform: { runner: layout.runner } }, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
          yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
          expect(yield* waitForFrenchLayout(hub, platform)).toEqual([
            { type: 'down', usage: 0x14, key: 'a' },
            { type: 'up', usage: 0x14 },
          ])
          expect(yield* probeKeyA(hub, platform)).toEqual([
            { type: 'down', usage: 0x14, key: 'a' },
            { type: 'up', usage: 0x14 },
          ])
          const spawnCalls = layout.calls.filter(call => call.command === 'xcrun' && call.args[0] === 'simctl' && call.args[1] === 'spawn')
          expect(spawnCalls.map(call => call.args)).toEqual([['simctl', 'spawn', FAKE_IOS_DEVICE_ID, 'defaults', 'read', '-g', 'AppleKeyboards']])
          expect(layout.calls.every(call => !call.args.includes('write'))).toBe(true)
        }),
      )
    },
    30_000,
  )

  it.effect(
    'reads AppleLanguages when AppleKeyboards has no list',
    () => {
      const layout = layoutRunner({
        keyboards: { stdout: '()\n' },
        languages: { stdout: '(\n    "fr-FR",\n    "en-US"\n)\n' },
      })
      return scenario({ platform: { runner: layout.runner } }, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
          yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
          expect(yield* waitForFrenchLayout(hub, platform)).toEqual([
            { type: 'down', usage: 0x14, key: 'a' },
            { type: 'up', usage: 0x14 },
          ])
          expect(defaultsKeys(layout.calls)).toEqual(['AppleKeyboards', 'AppleLanguages'])
        }),
      )
    },
    30_000,
  )

  it.effect(
    'keeps physical positions for Belgian French and does not read AppleLanguages when a keyboard list exists',
    () => {
      const layout = layoutRunner({
        keyboards: { stdout: '(\n    "fr_BE@hw=Belgian;sw=AZERTY"\n)\n' },
        languages: { stdout: '(\n    "fr-FR"\n)\n' },
      })
      return scenario({ platform: { runner: layout.runner } }, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
          yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
          for (let index = 0; index < 100 && defaultsKeys(layout.calls).length === 0; index += 1) {
            yield* nextTick()
          }
          for (let index = 0; index < 5; index += 1) {
            yield* nextTick()
          }
          expect(yield* probeKeyA(hub, platform)).toEqual([
            { type: 'down', usage: 0x04, key: 'a' },
            { type: 'up', usage: 0x04 },
          ])
          expect(defaultsKeys(layout.calls)).toEqual(['AppleKeyboards'])
        }),
      )
    },
    30_000,
  )

  it.effect(
    'does not wait for a slow layout read, uses positions until it finishes, then switches to French',
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>()
        const started = yield* Deferred.make<void>()
        const layout = layoutRunner({
          keyboards: { stdout: '(\n    "fr_FR@hw=French;sw=AZERTY"\n)\n', started, gate },
        })
        yield* scenario({ platform: { runner: layout.runner } }, ({ hub, platform }) =>
          Effect.gen(function* () {
            hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
            yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
            yield* Deferred.await(started)
            expect(yield* probeKeyA(hub, platform)).toEqual([
              { type: 'down', usage: 0x04, key: 'a' },
              { type: 'up', usage: 0x04 },
            ])
            yield* Deferred.succeed(gate, undefined)
            expect(yield* waitForFrenchLayout(hub, platform)).not.toBeNull()
            expect(defaultsKeys(layout.calls)).toEqual(['AppleKeyboards'])
          }),
        )
      }),
    30_000,
  )

  it.effect(
    'retries a failing keyboard layout read once after 500 ms, then reads AppleLanguages when no layout was ever known',
    () => {
      const layout = layoutRunner({
        keyboards: { failure: 'no keyboard defaults' },
        languages: { failure: 'no language defaults' },
      })
      return scenario({ platform: { runner: layout.runner } }, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
          yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
          expect(yield* advanceUntil(() => defaultsKeys(layout.calls).length >= 4, 20, 100)).toBe(true)
          expect(defaultsKeys(layout.calls)).toEqual(['AppleKeyboards', 'AppleKeyboards', 'AppleLanguages', 'AppleLanguages'])
          expect(yield* probeKeyA(hub, platform)).toEqual([
            { type: 'down', usage: 0x04, key: 'a' },
            { type: 'up', usage: 0x04 },
          ])
        }),
      )
    },
    30_000,
  )

  it.effect(
    'retries once after a 500 ms pause and uses the second keyboard layout result',
    () => {
      const layout = layoutRunner({
        keyboards: {
          failure: '`xcrun simctl spawn 11111111-1111-4111-8111-111111111111 defaults read -g AppleKeyboards` timed out after 5 s',
          retry: { stdout: '(\n    "fr_FR@hw=French;sw=AZERTY"\n)\n' },
        },
        languages: { stdout: '(\n    "fr-FR"\n)\n' },
      })
      return scenario({ platform: { runner: layout.runner } }, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
          yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
          for (let index = 0; index < 100 && defaultsKeys(layout.calls).length === 0; index += 1) {
            yield* nextTick()
          }
          expect(defaultsKeys(layout.calls)).toEqual(['AppleKeyboards'])
          yield* TestClock.adjust(Duration.millis(499))
          yield* nextTick()
          expect(defaultsKeys(layout.calls)).toEqual(['AppleKeyboards'])
          yield* TestClock.adjust(Duration.millis(1))
          expect(yield* waitForFrenchLayout(hub, platform)).not.toBeNull()
          expect(defaultsKeys(layout.calls)).toEqual(['AppleKeyboards', 'AppleKeyboards'])
        }),
      )
    },
    30_000,
  )

  it.effect(
    'reads AppleLanguages when defaults reports the AppleKeyboards key absent',
    () => {
      const layout = layoutRunner({
        keyboards: {
          failure:
            '`xcrun simctl spawn 11111111-1111-4111-8111-111111111111 defaults read -g AppleKeyboards` failed: The domain/default pair of (kCFPreferencesAnyApplication, AppleKeyboards) does not exist',
        },
        languages: { stdout: '(\n    "fr-FR"\n)\n' },
      })
      return scenario({ platform: { runner: layout.runner } }, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
          yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
          expect(yield* waitForFrenchLayout(hub, platform)).not.toBeNull()
          expect(defaultsKeys(layout.calls)).toEqual(['AppleKeyboards', 'AppleLanguages'])
        }),
      )
    },
    30_000,
  )

  it.effect(
    'treats Could not find key as absent without retrying AppleKeyboards',
    () => {
      const layout = layoutRunner({
        keyboards: { failure: '`xcrun simctl spawn 11111111-1111-4111-8111-111111111111 defaults read -g AppleKeyboards` failed: Could not find key' },
        languages: { stdout: '(\n    "fr-FR"\n)\n' },
      })
      return scenario({ platform: { runner: layout.runner } }, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
          yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
          expect(yield* waitForFrenchLayout(hub, platform)).not.toBeNull()
          expect(defaultsKeys(layout.calls)).toEqual(['AppleKeyboards', 'AppleLanguages'])
        }),
      )
    },
    30_000,
  )

  it.effect(
    'reads AppleLanguages after AppleKeyboards still errors when no layout was ever known',
    () => {
      const layout = layoutRunner({
        keyboards: { failure: '`xcrun simctl spawn 11111111-1111-4111-8111-111111111111 defaults read -g AppleKeyboards` timed out after 5 s' },
        languages: { stdout: '(\n    "fr-FR"\n)\n' },
      })
      return scenario({ platform: { runner: layout.runner } }, ({ hub, platform }) =>
        Effect.gen(function* () {
          hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
          yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
          for (let index = 0; index < 100 && defaultsKeys(layout.calls).length === 0; index += 1) {
            yield* nextTick()
          }
          yield* TestClock.adjust(Duration.millis(500))
          expect(yield* waitForFrenchLayout(hub, platform)).not.toBeNull()
          expect(defaultsKeys(layout.calls)).toEqual(['AppleKeyboards', 'AppleKeyboards', 'AppleLanguages'])
        }),
      )
    },
    30_000,
  )

  it.effect(
    'keeps the known French layout while a second session read is pending or fails, and updates on success',
    () =>
      Effect.gen(function* () {
        const behavior: LayoutBehavior = { keyboards: { stdout: '(\n    "fr_FR@hw=French;sw=AZERTY"\n)\n' } }
        const layout = layoutRunner(behavior)
        yield* scenario({ platform: { runner: layout.runner } }, ({ hub, platform }) =>
          Effect.gen(function* () {
            hub.setHubDeviceBooted(FAKE_IOS_DEVICE_ID, true)
            yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
            expect(yield* waitForFrenchLayout(hub, platform)).not.toBeNull()

            const gate = yield* Deferred.make<void>()
            const started = yield* Deferred.make<void>()
            behavior.keyboards = {
              failure: '`xcrun simctl spawn 11111111-1111-4111-8111-111111111111 defaults read -g AppleKeyboards` timed out after 5 s',
              gate,
              started,
            }
            yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
            yield* Deferred.await(started)
            expect(yield* probeKeyA(hub, platform)).toEqual([
              { type: 'down', usage: 0x14, key: 'a' },
              { type: 'up', usage: 0x14 },
            ])
            yield* Deferred.succeed(gate, undefined)
            yield* TestClock.adjust(Duration.millis(500))
            for (let index = 0; index < 10; index += 1) {
              yield* nextTick()
            }
            expect(yield* probeKeyA(hub, platform)).toEqual([
              { type: 'down', usage: 0x14, key: 'a' },
              { type: 'up', usage: 0x14 },
            ])
            expect(defaultsKeys(layout.calls)).toEqual(['AppleKeyboards', 'AppleKeyboards', 'AppleKeyboards'])

            behavior.keyboards = { stdout: '(\n    "fr_BE@hw=Belgian;sw=AZERTY"\n)\n' }
            yield* platform.start({ deviceId: DEVICE_ID, name: 'iPhone 15', booted: true })
            let positional = false
            for (let index = 0; index < 100 && !positional; index += 1) {
              yield* nextTick()
              const payloads = yield* probeKeyA(hub, platform)
              positional = parseUsage(payloads[0]) === 0x04
            }
            expect(positional).toBe(true)
          }),
        )
      }),
    30_000,
  )

  it.effect(
    'forgets held keys and modifiers when the input socket is lost',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          const shift = { ...noModifiers, shift: true }
          yield* platform.input(DEVICE_ID, [keyDown('ShiftLeft', 'Shift', shift), keyDown('KeyA', 'A', shift)])
          expect(yield* waitForWsMessages(hub, 2)).toBe(true)
          hub.dropWsSockets()
          expect(yield* advanceUntil(() => hub.wsOpenCount() === 0, 20, 50)).toBe(true)
          for (let index = 0; index < 20; index += 1) {
            yield* nextTick()
          }
          const before = hub.wsMessages.length
          yield* platform.input(DEVICE_ID, [keyDown('KeyA', 'a')])
          expect(yield* waitForWsMessages(hub, before + 1)).toBe(true)
          expect(hub.wsMessages.length).toBe(before + 1)
          expect(hub.wsMessages[before]?.payload).toEqual({ type: 'down', usage: 0x04, key: 'a' })
        }),
      ),
    30_000,
  )

  it.effect(
    'releases held keys and modifiers when a device is stopped',
    () =>
      scenario({}, ({ hub, platform }) =>
        Effect.gen(function* () {
          const shift = { ...noModifiers, shift: true }
          yield* platform.input(DEVICE_ID, [keyDown('ShiftLeft', 'Shift', shift), keyDown('KeyA', 'A', shift)])
          expect(yield* waitForWsMessages(hub, 2)).toBe(true)
          yield* platform.shutDown(DEVICE_ID)
          expect(yield* waitForWsMessages(hub, 4)).toBe(true)
          expect(hub.wsMessages.slice(2).map(message => message.payload)).toEqual([
            { type: 'up', usage: 0x04 },
            { type: 'up', usage: 0xe1 },
          ])
        }),
      ),
    30_000,
  )

  it.effect(
    'keeps the newer link input state when an old socket ends after it was replaced',
    () =>
      scenario({}, ({ hub, binDir }) =>
        Effect.gen(function* () {
          const sockets: Array<{
            readonly queue: Queue.Queue<Uint8Array | string, DeviceCockpitOperationError | Cause.Done>
            readonly sent: Array<Uint8Array | string>
          }> = []
          const customHub: DeviceHubShape = {
            ...createLoopbackHub(hub.baseUrl),
            openSocket: () =>
              Effect.gen(function* () {
                const queue = yield* Queue.unbounded<Uint8Array | string, DeviceCockpitOperationError | Cause.Done>()
                yield* Queue.offer(queue, Uint8Array.of(0x83))
                const sent: Array<Uint8Array | string> = []
                const record = { queue, sent }
                sockets.push(record)

                return {
                  send: (message: Uint8Array | string) =>
                    Effect.sync(() => {
                      record.sent.push(message)
                    }),
                  messages: Stream.fromQueue(queue),
                  close: Effect.void,
                }
              }),
          }
          const customPlatform = yield* makeDevicePlatformIos(customHub, { platform: 'darwin', env: { PATH: binDir } })
          const viewer = yield* Effect.forkChild(Stream.runDrain(customPlatform.liveFrames({ deviceId: DEVICE_ID, media: 'h264', viewerId: 'old-link' })))
          for (let index = 0; index < 100 && sockets.length < 1; index += 1) {
            yield* nextTick()
          }
          expect(sockets).toHaveLength(1)
          yield* Fiber.interrupt(viewer)
          for (let index = 0; index < 10; index += 1) {
            yield* nextTick()
          }
          yield* customPlatform.input(DEVICE_ID, [keyDown('KeyA', 'a')])
          for (let index = 0; index < 100 && (sockets.length < 2 || sockets[1]!.sent.length < 1); index += 1) {
            yield* nextTick()
          }
          expect(sockets).toHaveLength(2)
          expect(sockets[1]!.sent).toHaveLength(1)
          Queue.endUnsafe(sockets[0]!.queue)
          for (let index = 0; index < 20; index += 1) {
            yield* nextTick()
          }
          yield* customPlatform.input(DEVICE_ID, [keyUp('KeyA', 'a')])
          expect(sockets[1]!.sent).toHaveLength(2)
        }),
      ),
    30_000,
  )
})
