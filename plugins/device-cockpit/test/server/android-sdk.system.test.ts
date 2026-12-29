import { spawnSync } from '../support/node-sync.ts'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from '../support/node-sync.ts'
import { tmpdir } from '../support/node-sync.ts'
import { join, win32 } from '../support/node-sync.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Path, Schema } from 'effect'
import { DeviceOperationFailed } from '../../src/domain/device-errors.ts'
import { makeNodeSpawner, nodeFileSystem } from '../support/node-platform.ts'
import {
  ANDROID_EMULATOR_FFMPEG_NO_LIBX264_MESSAGE,
  ANDROID_EMULATOR_FFMPEG_NOT_FOUND_MESSAGE,
  ANDROID_SDK_NOT_FOUND_MESSAGE,
  androidHubEnvironment,
  commandEnvironmentOf,
  discoverAndroidSdk,
  ensureAndroidEmulatorFfmpeg,
  fsExecutableFile,
  fsPathExists,
  missingPlatformToolsMessage,
  prepareAndroidHubSdkRoot,
} from '../../src/server/android-sdk.ts'
import { makeSpawnCommandRunner } from '../../src/server/command-runner.ts'
import type { CommandRunner } from '../../src/server/command-runner.ts'

const spawner = makeNodeSpawner()
const realExists = fsPathExists(nodeFileSystem)
const realExecutable = fsExecutableFile(nodeFileSystem, process.platform)

const withTemp = <A, E, R>(run: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'android-sdk-test-'))),
    run,
    dir => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  )

const makeSdk = (root: string, tools: { readonly adb?: boolean; readonly emulator?: boolean }): void => {
  if (tools.adb === true) {
    mkdirSync(join(root, 'platform-tools'), { recursive: true })
    writeFileSync(join(root, 'platform-tools', 'adb'), '')
  }
  if (tools.emulator === true) {
    mkdirSync(join(root, 'emulator'), { recursive: true })
    writeFileSync(join(root, 'emulator', 'emulator'), '')
  }
}

const script = (body: string): string => `#!${process.execPath}\n${body}\n`

const writeExecutable = (path: string, body: string): void => {
  writeFileSync(path, script(body), { mode: 0o755 })
  chmodSync(path, 0o755)
}

describe('Android SDK discovery', () => {
  it.effect('searches explicit roots, then the default location, then adb on PATH and prefers roots with both tools', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const explicit = join(dir, 'explicit')
        const second = join(dir, 'second')
        const macDefault = join(dir, 'home', 'Library', 'Android', 'sdk')
        makeSdk(explicit, { emulator: true })
        makeSdk(second, { adb: true, emulator: true })
        makeSdk(macDefault, { adb: true, emulator: true })
        const withExplicit = yield* discoverAndroidSdk({
          env: { ANDROID_HOME: explicit, ANDROID_SDK_ROOT: second, PATH: '' },
          platform: 'darwin',
          homeDir: join(dir, 'home'),
          exists: realExists,
        })
        expect(withExplicit.available).toBe(true)
        expect(withExplicit.root).toBe(second)
        expect(withExplicit.adbPath).toBe(join(second, 'platform-tools', 'adb'))
        expect(withExplicit.emulatorPath).toBe(join(second, 'emulator', 'emulator'))

        const incompleteExplicit = join(dir, 'incomplete')
        makeSdk(incompleteExplicit, { adb: true })
        const fallsBackToDefault = yield* discoverAndroidSdk({
          env: { ANDROID_HOME: incompleteExplicit, PATH: '' },
          platform: 'darwin',
          homeDir: join(dir, 'home'),
          exists: realExists,
        })
        expect(fallsBackToDefault.root).toBe(macDefault)
        expect(fallsBackToDefault.hasEmulator).toBe(true)

        const phoneOnly = join(dir, 'phone-only')
        makeSdk(phoneOnly, { adb: true })
        const phone = yield* discoverAndroidSdk({
          env: { ANDROID_HOME: phoneOnly, PATH: '' },
          platform: 'darwin',
          homeDir: join(dir, 'home-phone'),
          exists: realExists,
        })
        expect(phone.available).toBe(true)
        expect(phone.root).toBe(phoneOnly)
        expect(phone.hasEmulator).toBe(false)
        expect(phone.emulatorPath).toBeNull()
        expect(phone.reason).toBeNull()
      }),
    ),
  )

  it.effect('rejects emulator-only roots with the Platform-Tools message and reports a missing SDK clearly', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const emulatorOnly = join(dir, 'emulator-only')
        makeSdk(emulatorOnly, { emulator: true })
        const rejected = yield* discoverAndroidSdk({
          env: { ANDROID_HOME: emulatorOnly, PATH: '' },
          platform: 'darwin',
          homeDir: join(dir, 'home'),
          exists: realExists,
        })
        expect(rejected.available).toBe(false)
        expect(rejected.reason).toBe(missingPlatformToolsMessage(emulatorOnly))
        expect(rejected.reason).toContain('Platform-Tools are missing from')

        const missing = yield* discoverAndroidSdk({
          env: { PATH: '' },
          platform: 'darwin',
          homeDir: join(dir, 'home'),
          exists: realExists,
        })
        expect(missing.available).toBe(false)
        expect(missing.reason).toBe(ANDROID_SDK_NOT_FOUND_MESSAGE)
      }),
    ),
  )

  it.effect('derives an SDK root two levels above adb found on PATH and follows Linux and Windows default paths', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const sdk = join(dir, 'sdk')
        makeSdk(sdk, { adb: true })
        const onPath = yield* discoverAndroidSdk({
          env: { PATH: `${join(sdk, 'platform-tools')}${process.platform === 'win32' ? ';' : ':'}${join(dir, 'empty')}` },
          platform: 'darwin',
          homeDir: join(dir, 'home'),
          exists: realExists,
        })
        expect(onPath.available).toBe(true)
        expect(onPath.root).toBe(sdk)
        expect(onPath.hasEmulator).toBe(false)

        const linuxRoot = join(dir, 'linux-home', 'Android', 'Sdk')
        const linuxAdb = join(linuxRoot, 'platform-tools', 'adb')
        const linuxEmulator = join(linuxRoot, 'emulator', 'emulator')
        const linux = yield* discoverAndroidSdk({
          env: { PATH: '' },
          platform: 'linux',
          homeDir: join(dir, 'linux-home'),
          exists: path => Effect.succeed(path === linuxAdb || path === linuxEmulator),
        })
        expect(linux.root).toBe(linuxRoot)

        const winRoot = win32.join(String.raw`C:\Users\fake\AppData\Local`, 'Android', 'Sdk')
        const winAdb = win32.join(winRoot, 'platform-tools', 'adb.exe')
        const winEmulator = win32.join(winRoot, 'emulator', 'emulator.exe')
        const windows = yield* discoverAndroidSdk({
          env: { Path: '' },
          platform: 'win32',
          homeDir: String.raw`C:\Users\fake`,
          exists: path => Effect.succeed(path === winAdb || path === winEmulator),
        })
        expect(windows.root).toBe(winRoot)
        expect(windows.adbPath).toBe(winAdb)
        expect(windows.emulatorPath).toBe(winEmulator)
      }),
    ),
  )
})

describe('Android command environment', () => {
  it.effect('passes the three Android home variables to child commands and builds the hub environment part', () =>
    Effect.sync(() => {
      const commandEnv = commandEnvironmentOf({
        PATH: '/bin',
        ANDROID_HOME: '/fake/sdk',
        ANDROID_USER_HOME: '/fake/user',
        ANDROID_EMULATOR_HOME: '/fake/emu',
        ANDROID_AVD_HOME: '/fake/avd',
        SERVE_EMU_FFMPEG: '/fake/ffmpeg',
        SECRET_TOKEN: 'hidden',
      })
      expect(commandEnv).toEqual({
        PATH: '/bin',
        ANDROID_HOME: '/fake/sdk',
        ANDROID_USER_HOME: '/fake/user',
        ANDROID_EMULATOR_HOME: '/fake/emu',
        ANDROID_AVD_HOME: '/fake/avd',
        SERVE_EMU_FFMPEG: '/fake/ffmpeg',
      })
      expect(
        androidHubEnvironment({
          sdk: { available: true, root: '/fake/sdk' },
          ffmpegPath: '/usr/local/bin/ffmpeg',
          env: {
            ANDROID_USER_HOME: '/fake/user',
            ANDROID_EMULATOR_HOME: '/fake/emu',
            ANDROID_AVD_HOME: '/fake/avd',
            SERVE_EMU_FFMPEG: '/old/ffmpeg',
          },
        }),
      ).toEqual({
        ANDROID_HOME: '/fake/sdk',
        SERVE_EMU_FFMPEG: '/usr/local/bin/ffmpeg',
        ANDROID_USER_HOME: '/fake/user',
        ANDROID_EMULATOR_HOME: '/fake/emu',
        ANDROID_AVD_HOME: '/fake/avd',
      })
      expect(
        androidHubEnvironment({
          sdk: { available: false, root: null },
          ffmpegPath: null,
          env: {},
        }),
      ).toEqual({})
    }),
  )
})

const makeHubSdk = (dir: string, name: string) => {
  const root = join(dir, name)
  mkdirSync(join(root, 'platform-tools'), { recursive: true })
  writeFileSync(join(root, 'platform-tools', 'adb'), '')
  mkdirSync(join(root, 'emulator'), { recursive: true })
  return { root, emulatorPath: join(root, 'emulator', 'emulator') }
}

const LoggedEmulatorSchema = Schema.Struct({
  args: Schema.Array(Schema.String),
  androidHome: Schema.String,
  androidSdkRoot: Schema.String,
})

describe('Android hub SDK preparation', () => {
  it.effect('keeps the real SDK folder when the emulator accepts the option or fails the check another way', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const sdk = makeHubSdk(dir, 'sdk')
        writeExecutable(sdk.emulatorPath, `process.stdout.write('Android emulator version 35.0.0\\n')`)
        const hubDir = join(dir, 'data', 'hub')
        const accepted = yield* prepareAndroidHubSdkRoot({
          fs: nodeFileSystem,
          path,
          runner: makeSpawnCommandRunner({}, spawner),
          platform: 'darwin',
          sdk: { root: sdk.root, emulatorPath: sdk.emulatorPath, hasAdb: true },
          hubDir,
          timeoutMs: 1000,
        })
        expect(accepted).toBe(sdk.root)
        expect(existsSync(join(hubDir, 'android-sdk'))).toBe(false)

        writeExecutable(sdk.emulatorPath, `process.stderr.write('some other failure\\n'); process.exit(7)`)
        const failed = yield* prepareAndroidHubSdkRoot({
          fs: nodeFileSystem,
          path,
          runner: makeSpawnCommandRunner({}, spawner),
          platform: 'darwin',
          sdk: { root: sdk.root, emulatorPath: sdk.emulatorPath, hasAdb: true },
          hubDir,
          timeoutMs: 1000,
        })
        expect(failed).toBe(sdk.root)
        expect(existsSync(join(hubDir, 'android-sdk'))).toBe(false)

        const windowsRoot = join(dir, 'windows-sdk')
        const marker = join(dir, 'windows-check-ran')
        mkdirSync(join(windowsRoot, 'emulator'), { recursive: true })
        writeExecutable(
          join(windowsRoot, 'emulator', 'emulator'),
          `require('node:fs').writeFileSync(${JSON.stringify(marker)}, ''); process.stderr.write('unknown option: -no-metrics\\n'); process.exit(1)`,
        )
        const windows = yield* prepareAndroidHubSdkRoot({
          fs: nodeFileSystem,
          path,
          runner: makeSpawnCommandRunner({}, spawner),
          platform: 'win32',
          sdk: { root: windowsRoot, emulatorPath: join(windowsRoot, 'emulator', 'emulator'), hasAdb: true },
          hubDir,
          timeoutMs: 1000,
        })
        expect(windows).toBe(windowsRoot)
        expect(existsSync(marker)).toBe(false)
      }),
    ).pipe(Effect.provide(Path.layer)),
  )

  it.effect('uses a shim SDK folder when the emulator refuses -no-metrics and keeps the real SDK untouched', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const sdk = makeHubSdk(dir, "Android SDK 'Quoted'")
        const logPath = join(dir, 'received.json')
        writeExecutable(
          sdk.emulatorPath,
          `const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('-version')) {
  process.stderr.write('unknown option: -no-metrics\\n')
  process.exit(1)
}
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  args,
  androidHome: process.env.ANDROID_HOME ?? null,
  androidSdkRoot: process.env.ANDROID_SDK_ROOT ?? null,
}))`,
        )
        const before = readdirSync(sdk.root).sort()
        const hubDir = join(dir, 'data', 'hub')
        const shimRoot =
          (yield* prepareAndroidHubSdkRoot({
            fs: nodeFileSystem,
            path,
            runner: makeSpawnCommandRunner({}, spawner),
            platform: 'darwin',
            sdk: { root: sdk.root, emulatorPath: sdk.emulatorPath, hasAdb: true },
            hubDir,
            timeoutMs: 1000,
          })) ?? ''
        expect(shimRoot).toBe(join(hubDir, 'android-sdk'))
        expect(readlinkSync(join(shimRoot, 'platform-tools'))).toBe(join(sdk.root, 'platform-tools'))
        const scriptPath = join(shimRoot, 'emulator', 'emulator')
        expect(statSync(scriptPath).isFile()).toBe(true)
        expect(statSync(scriptPath).mode & 0o111).not.toBe(0)
        expect(readdirSync(sdk.root).sort()).toEqual(before)
        expect(readdirSync(join(sdk.root, 'emulator'))).toEqual(['emulator'])
        expect(readdirSync(join(sdk.root, 'platform-tools'))).toEqual(['adb'])

        const hubArgs = [
          '-avd',
          'Demo Phone',
          '-no-audio',
          '-no-window',
          '-no-metrics',
          '-gpu',
          'auto',
          '-no-boot-anim',
          '-port',
          '5554',
          '-camera-back',
          'imagefile:/tmp/camera back.png',
        ]
        const received = spawnSync(scriptPath, hubArgs, {
          env: { ...process.env, ANDROID_HOME: shimRoot, ANDROID_SDK_ROOT: shimRoot },
          encoding: 'utf8',
        })
        expect(received.status).toBe(0)
        expect(received.stderr).toBe('')
        const logged = Schema.decodeUnknownSync(Schema.fromJsonString(LoggedEmulatorSchema))(readFileSync(logPath, 'utf8'))
        expect(logged.args).toEqual(hubArgs.filter(arg => arg !== '-no-metrics'))
        expect(logged.androidHome).toBe(sdk.root)
        expect(logged.androidSdkRoot).toBe(sdk.root)
      }),
    ).pipe(Effect.provide(Path.layer)),
  )

  it.effect('provides an avdmanager shim for an SDK without command-line tools', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const sdk = makeHubSdk(dir, 'sdk-without-cmdline-tools')
        writeExecutable(sdk.emulatorPath, `process.stderr.write('unknown option: -no-metrics\\n'); process.exit(1)`)
        const hubDir = join(dir, 'data', 'hub')
        const shimRoot =
          (yield* prepareAndroidHubSdkRoot({
            fs: nodeFileSystem,
            path,
            runner: makeSpawnCommandRunner({}, spawner),
            platform: 'linux',
            sdk: { root: sdk.root, emulatorPath: sdk.emulatorPath, hasAdb: true },
            hubDir,
            timeoutMs: 1000,
          })) ?? ''
        const shimAvdmanager = join(shimRoot, 'cmdline-tools', 'latest', 'bin', 'avdmanager')
        expect(existsSync(shimAvdmanager)).toBe(true)
        expect(statSync(shimAvdmanager).mode & 0o111).not.toBe(0)
        const emptyList = spawnSync(shimAvdmanager, ['list', 'avd'], { encoding: 'utf8' })
        expect(emptyList.status).toBe(0)
        expect(emptyList.stdout).toContain('Available Android Virtual Devices:')

        const realAvdmanager = join(sdk.root, 'cmdline-tools', 'latest', 'bin', 'avdmanager')
        const marker = join(dir, 'real-avdmanager.txt')
        mkdirSync(join(sdk.root, 'cmdline-tools', 'latest', 'bin'), { recursive: true })
        writeExecutable(
          realAvdmanager,
          `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(process.argv.slice(2))); process.stdout.write('real avdmanager output\\n')`,
        )
        const rebuilt =
          (yield* prepareAndroidHubSdkRoot({
            fs: nodeFileSystem,
            path,
            runner: makeSpawnCommandRunner({}, spawner),
            platform: 'linux',
            sdk: { root: sdk.root, emulatorPath: sdk.emulatorPath, hasAdb: true },
            hubDir,
            timeoutMs: 1000,
          })) ?? ''
        const delegated = spawnSync(join(rebuilt, 'cmdline-tools', 'latest', 'bin', 'avdmanager'), ['list', 'avd'], { encoding: 'utf8' })
        expect(delegated.status).toBe(0)
        expect(delegated.stdout).toContain('real avdmanager output')
        expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual(['list', 'avd'])
      }),
    ).pipe(Effect.provide(Path.layer)),
  )

  it.effect('keeps the real SDK folder when the emulator check hangs', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const sdk = makeHubSdk(dir, 'slow-sdk')
        const pidFile = join(dir, 'hanging-emulator.pid')
        writeFileSync(sdk.emulatorPath, `#!/bin/sh\necho $$ > '${pidFile}'\nexec '${process.execPath}' -e 'setInterval(() => {}, 1000)'\n`, { mode: 0o755 })
        chmodSync(sdk.emulatorPath, 0o755)
        const hubDir = join(dir, 'data', 'hub')
        const root = yield* prepareAndroidHubSdkRoot({
          fs: nodeFileSystem,
          path,
          runner: makeSpawnCommandRunner({}, spawner),
          platform: 'darwin',
          sdk: { root: sdk.root, emulatorPath: sdk.emulatorPath, hasAdb: true },
          hubDir,
          timeoutMs: 1000,
        })
        expect(root).toBe(sdk.root)
        expect(existsSync(join(hubDir, 'android-sdk'))).toBe(false)
        const pid = Number(readFileSync(pidFile, 'utf8').trim())
        expect(pid).toBeGreaterThan(0)
        expect(() => process.kill(pid, 0)).toThrow()
      }),
    ).pipe(Effect.provide(Path.layer)),
  )

  it.effect('waits ten seconds for the emulator check by default', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const sdk = makeHubSdk(dir, 'default-timeout-sdk')
        let observedTimeoutMs: number | null = null
        const runner: CommandRunner = {
          run: (_command, _args, options) => {
            observedTimeoutMs = options.timeoutMs
            return Effect.succeed({ stdout: new Uint8Array(), stderr: '', exitCode: 0, signal: null })
          },
        }
        const root = yield* prepareAndroidHubSdkRoot({
          fs: nodeFileSystem,
          path,
          runner,
          platform: 'darwin',
          sdk: { root: sdk.root, emulatorPath: sdk.emulatorPath, hasAdb: true },
          hubDir: join(dir, 'data', 'hub'),
        })
        expect(root).toBe(sdk.root)
        expect(observedTimeoutMs).toBe(10_000)
      }),
    ).pipe(Effect.provide(Path.layer)),
  )
})

describe('Android emulator ffmpeg check', () => {
  it.effect('treats an existing file as executable on Windows, where a file mode has no execute bit', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const file = join(dir, 'ffmpeg.exe')
        writeFileSync(file, '')
        chmodSync(file, 0o644)
        expect(yield* fsExecutableFile(nodeFileSystem, 'win32')(file)).toBe(true)
        expect(yield* fsExecutableFile(nodeFileSystem, 'darwin')(file)).toBe(false)
      }),
    ),
  )

  it.effect('finds ffmpeg on PATH or in the extra folders and checks the libx264 encoder', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const binDir = join(dir, 'bin')
        const extraDir = join(dir, 'extra')
        const emptyDir = join(dir, 'empty')
        mkdirSync(binDir)
        mkdirSync(extraDir)
        mkdirSync(emptyDir)
        writeExecutable(join(binDir, 'ffmpeg'), `process.stdout.write(' V....D libx264              H.264 / AVC\\n')`)
        const runner = makeSpawnCommandRunner(commandEnvironmentOf({ PATH: binDir }), spawner)
        const found = yield* ensureAndroidEmulatorFfmpeg({
          env: { PATH: binDir },
          platform: 'darwin',
          extraDirs: [],
          isExecutableFile: realExecutable,
          runner,
        })
        expect(found).toBe(join(binDir, 'ffmpeg'))

        writeExecutable(join(extraDir, 'ffmpeg'), `process.stdout.write(' V....D libx264              H.264 / AVC\\n')`)
        const fallback = yield* ensureAndroidEmulatorFfmpeg({
          env: { PATH: emptyDir },
          platform: 'darwin',
          extraDirs: [extraDir],
          isExecutableFile: realExecutable,
          runner: makeSpawnCommandRunner(commandEnvironmentOf({ PATH: emptyDir }), spawner),
        })
        expect(fallback).toBe(join(extraDir, 'ffmpeg'))
      }),
    ),
  )

  it.effect('gives one message when ffmpeg is not found anywhere and another when libx264 is absent', () =>
    withTemp(dir =>
      Effect.gen(function* () {
        const binDir = join(dir, 'bin')
        const emptyDir = join(dir, 'empty')
        mkdirSync(binDir)
        mkdirSync(emptyDir)
        const notFound = yield* Effect.flip(
          ensureAndroidEmulatorFfmpeg({
            env: { PATH: emptyDir },
            platform: 'darwin',
            extraDirs: [],
            isExecutableFile: realExecutable,
            runner: makeSpawnCommandRunner(commandEnvironmentOf({ PATH: emptyDir }), spawner),
          }),
        )
        expect(notFound).toBeInstanceOf(DeviceOperationFailed)
        expect(notFound.message).toBe(ANDROID_EMULATOR_FFMPEG_NOT_FOUND_MESSAGE)
        expect(notFound.message).toContain('not found')
        expect(notFound.message).toContain('/opt/homebrew/bin')
        expect(notFound.message).not.toContain('missing')

        writeExecutable(join(binDir, 'ffmpeg'), `process.stdout.write(' V..... h263                 H.263\\n')`)
        const noLibx264 = yield* Effect.flip(
          ensureAndroidEmulatorFfmpeg({
            env: { PATH: binDir },
            platform: 'darwin',
            extraDirs: [],
            isExecutableFile: realExecutable,
            runner: makeSpawnCommandRunner(commandEnvironmentOf({ PATH: binDir }), spawner),
          }),
        )
        expect(noLibx264.message).toBe(ANDROID_EMULATOR_FFMPEG_NO_LIBX264_MESSAGE)
        expect(noLibx264.message).toContain('libx264')
        expect(noLibx264.message).not.toContain('not found')

        writeExecutable(join(binDir, 'ffmpeg'), 'process.exit(1)')
        const failed = yield* Effect.flip(
          ensureAndroidEmulatorFfmpeg({
            env: { PATH: binDir },
            platform: 'darwin',
            extraDirs: [],
            isExecutableFile: realExecutable,
            runner: makeSpawnCommandRunner(commandEnvironmentOf({ PATH: binDir }), spawner),
          }),
        )
        expect(failed.message).toBe(ANDROID_EMULATOR_FFMPEG_NO_LIBX264_MESSAGE)
      }),
    ),
  )
})
