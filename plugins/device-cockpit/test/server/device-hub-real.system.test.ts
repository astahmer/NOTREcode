import { describe, expect, it } from '@effect/vitest'
import { Clock, Deferred, Duration, Effect, Fiber, FileSystem, Option, Path, Queue, Ref, Schedule, Stream } from 'effect'
import { chmod, execFileSync, mkdir, mkdtemp, readFile, readlink, spawn, stat, tmpdir, writeFile } from '../support/node-sync.ts'
import { join } from '../support/node-sync.ts'
import { ChildProcessSpawner } from 'effect/process'
import { makeNodeSpawner, nodeFileSystem } from '../support/node-platform.ts'
import { nodeHttpRequest, nodeHttpStreamRequest } from '../support/node-http.ts'
import { deviceToolSpecs } from '../../src/domain/device-tools.ts'
import { makeRealDeviceTools } from '../../src/server/device-tools-real.ts'
import { makeRealDeviceHub } from '../../src/server/device-hub-real.ts'
import { isOurHelperProcess, isOurHubProcess, parseProcessTable } from '../../src/server/device-processes.ts'

const tempDir = (prefix: string) => mkdtemp(join(tmpdir(), prefix))

const hubReadyScript = (insecure = false, spawnHelperPidFile: string | null = null) => `import http from 'node:http'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
const token = 'test-token-secret-123'
const server = http.createServer((req, res) => {
  if (req.url === '/api/devices') {
    const ok = ${insecure ? 'true' : "req.headers.authorization === 'Bearer ' + token"}
    if (ok) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ simulators: [], emulators: [], errors: [] }))
    } else {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false }))
    }
    return
  }
  res.writeHead(404)
  res.end()
})
server.listen(0, '127.0.0.1', () => {
  console.log('Expo Device Hub ready')
  console.log('')
  console.log('Local:   http://localhost:' + server.address().port + '/?token=' + token)
  ${
    spawnHelperPidFile === null
      ? ''
      : `const here = path.dirname(fileURLToPath(import.meta.url))
  const helper = path.resolve(here, '../../vendor/serve-sim/dist/serve-sim.js')
  const child = spawn(process.execPath, [helper, '--detach', '--quiet'], { detached: true, stdio: 'ignore', env: process.env, cwd: here })
  child.unref()`
  }
})
process.on('SIGTERM', () => {
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 150).unref()
})
`

const helperScript = (pidFile: string) => `import fs from 'node:fs'
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
setInterval(() => {}, 1000)
`

const prepareHubInstall = async (dataDir: string, script: string, helperPidFile: string | null = null) => {
  const hubRoot = join(dataDir, 'tools', 'expo-device-hub-0.26.1')
  const packageRoot = join(hubRoot, 'node_modules', 'expo-device-hub')
  const serverDir = join(packageRoot, 'dist', 'server')
  await mkdir(serverDir, { recursive: true })
  await writeFile(join(hubRoot, '.install-complete'), '0.26.1')
  await writeFile(join(serverDir, 'cli.mjs'), script)
  if (helperPidFile !== null) {
    const helperDir = join(packageRoot, 'vendor', 'serve-sim', 'dist')
    await mkdir(helperDir, { recursive: true })
    await writeFile(join(helperDir, 'serve-sim.js'), helperScript(helperPidFile))
  }
  return packageRoot
}

const waitUntil = (check: () => Promise<boolean>, attempts = 80) =>
  Effect.promise(check).pipe(
    Effect.repeat({ until: found => found, schedule: Schedule.spaced(Duration.millis(50)) }),
    Effect.timeoutOption(Duration.millis(attempts * 50)),
    Effect.map(Option.isSome),
  )

const pidAlive = (pid: number): boolean => {
  try {
    globalThis.process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const hubCrashScript = `import http from 'node:http'
const token = 'crash-token'
const server = http.createServer((req, res) => {
  if (req.url === '/api/devices' && req.headers.authorization === 'Bearer ' + token) {
    res.writeHead(200); res.end('{}'); return
  }
  res.writeHead(401); res.end('{}')
})
server.listen(0, '127.0.0.1', () => {
  console.log('Expo Device Hub ready')
  console.log('Local:   http://localhost:' + server.address().port + '/?token=' + token)
  setTimeout(() => process.exit(1), 100)
})
`

describe('real DeviceHub', () => {
  it.live(
    'starts one hub with the fixed flags and allow-listed env, requires token readiness, and stops it',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-start-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript()))
          const androidHome = join(dir, 'android-sdk')
          const platformTools = join(androidHome, 'platform-tools')
          const androidEmulatorDir = join(androidHome, 'emulator')
          const androidUserHome = join(dir, 'android-user')
          const androidEmulatorHome = join(dir, 'android-emulator')
          const androidAvdHome = join(dir, 'android-avd')
          const binDir = join(dir, 'bin')
          const fakeFfmpeg = join(binDir, 'ffmpeg')
          yield* Effect.promise(async () => {
            await mkdir(platformTools, { recursive: true })
            await writeFile(join(platformTools, 'adb'), '')
            await mkdir(androidEmulatorDir, { recursive: true })
            await writeFile(join(androidEmulatorDir, 'emulator'), '')
            await mkdir(binDir, { recursive: true })
            await writeFile(fakeFfmpeg, '', { mode: 0o755 })
          })
          const path = yield* Path.Path
          const spawns: Array<{ readonly program: string; readonly args: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>> }> = []
          const spawner = makeNodeSpawner({
            record: call => {
              spawns.push({ program: call.program, args: call.args, env: call.env })
            },
          })
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            env: {
              ...globalThis.process.env,
              NOTRECODE_HOME: '/secret/home',
              NOTRECODE_SECRET_KEY: 'shh',
              DEVELOPER_DIR: '/opt/fake-xcode/Contents/Developer',
              PATH: `${binDir}:/usr/bin:/bin`,
              ANDROID_HOME: androidHome,
              ANDROID_USER_HOME: androidUserHome,
              ANDROID_EMULATOR_HOME: androidEmulatorHome,
              ANDROID_AVD_HOME: androidAvdHome,
              SERVE_EMU_FFMPEG: undefined,
            },
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              const [first, second] = yield* Effect.all([hub.ensureReady, hub.ensureReady], { concurrency: 'unbounded' })
              expect(first).toEqual({ state: 'ready', detail: null })
              expect(second).toEqual({ state: 'ready', detail: null })
              const hubSpawns = spawns.filter(call => call.program === globalThis.process.execPath && call.args[0]?.endsWith('cli.mjs'))
              expect(hubSpawns).toHaveLength(1)
              const launched = hubSpawns[0]
              expect(launched?.args).toEqual([
                join(dataDir, deviceToolSpecs.hub.folder, deviceToolSpecs.hub.entry),
                '--port',
                '0',
                '--host',
                '127.0.0.1',
                '--require-token',
                '--hide-sidebar',
                '--hide-boot-device',
              ])
              expect(launched?.args.join(' ')).not.toContain('test-token-secret-123')
              expect(launched?.env['NOTRECODE_HOME']).toBeUndefined()
              expect(launched?.env['NOTRECODE_SECRET_KEY']).toBeUndefined()
              expect(launched?.env['NO_COLOR']).toBe('1')
              expect(launched?.env['FORCE_COLOR']).toBe('0')
              expect(launched?.env['DEVELOPER_DIR']).toBe('/opt/fake-xcode/Contents/Developer')
              expect(launched?.env['EXPO_DEVICE_HUB_STATE_DIR']).toContain(join(dataDir, 'hub', 'state'))
              expect(launched?.env['SERVE_SIM_STATE_DIR']).toContain(join(dataDir, 'hub', 'serve-sim'))
              expect(launched?.env['ARGENT_MCP_LOG']).toContain('argent-empty.log')
              if (globalThis.process.platform === 'darwin') {
                expect(launched?.env['PATH']).toContain('/opt/homebrew/bin')
                expect(launched?.env['PATH']).toContain('/usr/local/bin')
              }
              expect(launched?.env['PATH']).toContain(platformTools)
              expect(launched?.env['PATH']).toContain(androidEmulatorDir)
              expect(launched?.env['ANDROID_HOME']).toBe(androidHome)
              expect(launched?.env['SERVE_EMU_FFMPEG']).toBe(fakeFfmpeg)
              expect(launched?.env['ANDROID_USER_HOME']).toBe(androidUserHome)
              expect(launched?.env['ANDROID_EMULATOR_HOME']).toBe(androidEmulatorHome)
              expect(launched?.env['ANDROID_AVD_HOME']).toBe(androidAvdHome)
              const argent = yield* Effect.promise(() => readFile(launched?.env['ARGENT_MCP_LOG'] ?? '', 'utf8'))
              expect(argent).toBe('')
              const answer = yield* hub.call({ method: 'GET', path: '/api/devices' })
              expect(answer.status).toBe(200)
              const stateFile = yield* Effect.promise(() => readFile(join(dataDir, 'hub', 'process.json'), 'utf8'))
              expect(stateFile).not.toContain('test-token-secret-123')
              const pid = Number(JSON.parse(stateFile).pid)
              expect(pidAlive(pid)).toBe(true)
              yield* hub.stop
              expect(pidAlive(pid)).toBe(false)
              expect(
                yield* Effect.promise(() =>
                  stat(join(dataDir, 'hub', 'process.json'))
                    .then(() => true)
                    .catch(() => false),
                ),
              ).toBe(false)
              expect(yield* hub.ensureReady).toEqual({ state: 'ready', detail: null })
              expect(spawns.filter(call => call.program === globalThis.process.execPath && call.args[0]?.endsWith('cli.mjs'))).toHaveLength(2)
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'passes a shim Android SDK to the hub when the emulator refuses -no-metrics and rebuilds it on each start',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-shim-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript()))
          const androidHome = join(dir, 'Android SDK')
          const platformTools = join(androidHome, 'platform-tools')
          const emulatorPath = join(androidHome, 'emulator', 'emulator')
          yield* Effect.promise(async () => {
            await mkdir(platformTools, { recursive: true })
            await writeFile(join(platformTools, 'adb'), '')
            await mkdir(join(androidHome, 'emulator'), { recursive: true })
            await writeFile(emulatorPath, "#!/bin/sh\nprintf 'unknown option: -no-metrics\\n' >&2\nexit 1\n", { mode: 0o755 })
            await chmod(emulatorPath, 0o755)
          })
          const path = yield* Path.Path
          const spawns: Array<{ readonly program: string; readonly args: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>> }> = []
          const spawner = makeNodeSpawner({
            record: call => {
              spawns.push({ program: call.program, args: call.args, env: call.env })
            },
          })
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            env: {
              ...globalThis.process.env,
              PATH: '/usr/bin:/bin',
              ANDROID_HOME: androidHome,
            },
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect(yield* hub.ensureReady).toEqual({ state: 'ready', detail: null })
              const firstSpawns = spawns.filter(call => call.program === globalThis.process.execPath && call.args[0]?.endsWith('cli.mjs'))
              expect(firstSpawns).toHaveLength(1)
              const shimRoot = join(dataDir, 'hub', 'android-sdk')
              expect(firstSpawns[0]?.env['ANDROID_HOME']).toBe(shimRoot)
              const cameraBlocker = firstSpawns[0]?.env['SERVE_EMU_CAMERA_DIR'] ?? ''
              expect(cameraBlocker).not.toBe('')
              expect((yield* Effect.promise(() => stat(cameraBlocker))).isFile()).toBe(true)
              expect(yield* Effect.promise(() => readlink(join(shimRoot, 'platform-tools')))).toBe(platformTools)
              expect(yield* Effect.promise(() => readlink(join(shimRoot, 'emulator', 'emulator')).catch(() => null))).toBeNull()
              expect((yield* Effect.promise(() => stat(join(shimRoot, 'emulator', 'emulator')))).isFile()).toBe(true)
              yield* Effect.promise(() => writeFile(emulatorPath, '#!/bin/sh\nprintf "Android emulator version 99.0.0\\n"\nexit 0\n', { mode: 0o755 }))
              yield* hub.stop
              expect(yield* hub.ensureReady).toEqual({ state: 'ready', detail: null })
              const allSpawns = spawns.filter(call => call.program === globalThis.process.execPath && call.args[0]?.endsWith('cli.mjs'))
              expect(allSpawns).toHaveLength(2)
              expect(allSpawns[1]?.env['ANDROID_HOME']).toBe(androidHome)
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'refuses to stay ready when the hub answers without a token',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-insecure-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript(true)))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              const status = yield* hub.ensureReady
              expect(status.state).toBe('failed')
              expect(status.detail).toContain('without its token')
              const error = yield* Effect.flip(hub.call({ method: 'GET', path: '/api/devices' }))
              expect(error).toMatchObject({ _tag: 'DeviceOperationFailed' })
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'never lets the hub download the Android phone helper itself',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-no-download-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript()))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const fetched: Array<string> = []
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
            fetchImpl: async url => {
              fetched.push(url)
              return new Response('', { status: 500 })
            },
          })
          const requestedUrls: Array<string> = []
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: request => {
              requestedUrls.push(request.url)
              return nodeHttpRequest(request)
            },
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect((yield* hub.ensureReady).state).toBe('ready')
              expect((yield* hub.call({ method: 'GET', path: '/api/devices' })).status).toBe(200)
              expect(yield* tools.entryPath('androidPhoneHelper')).toBeNull()
              expect(fetched).toEqual([])
              expect(requestedUrls.every(url => url.startsWith('http://127.0.0.1:'))).toBe(true)
              const helperFile = join(
                dataDir,
                'tools',
                'expo-device-hub-0.26.1',
                'node_modules',
                'expo-device-hub',
                'vendor',
                'serve-emu',
                'vendor',
                'scrcpy-server-v4.0',
              )
              expect(
                yield* Effect.promise(() =>
                  stat(helperFile)
                    .then(() => true)
                    .catch(() => false),
                ),
              ).toBe(false)
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'stops the detached helper it started with certainty',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-helper-'))
          const dataDir = join(dir, 'data')
          const pidFile = join(dir, 'helper.pid')
          const packageRoot = yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript(false, pidFile), pidFile))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect((yield* hub.ensureReady).state).toBe('ready')
              const exists = yield* waitUntil(async () => {
                try {
                  await readFile(pidFile, 'utf8')
                  return true
                } catch {
                  return false
                }
              })
              expect(exists).toBe(true)
              const helperPid = Number(yield* Effect.promise(() => readFile(pidFile, 'utf8')))
              expect(pidAlive(helperPid)).toBe(true)
              const hubRoot = join(packageRoot)
              yield* hub.stop
              const gone = yield* waitUntil(async () => !pidAlive(helperPid))
              expect(gone).toBe(true)
              expect(hubRoot).toContain('expo-device-hub')
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'streams HTTP chunks until the scope closes and reports non-2xx status',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-stream-'))
          const dataDir = join(dir, 'data')
          const closedFile = join(dir, 'closed.txt')
          const script = `import http from 'node:http'
import fs from 'node:fs'
const token = 'stream-token'
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + token) {
    res.writeHead(401); res.end('{}'); return
  }
  if (req.url === '/api/devices') { res.writeHead(200); res.end('{}'); return }
  if (req.url === '/vendor/serve-sim/helper/stream.avcc') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.write('first')
    setTimeout(() => res.write('second'), 30)
    req.on('close', () => fs.writeFileSync(${JSON.stringify(closedFile)}, 'closed'))
    return
  }
  res.writeHead(403); res.end('{}')
})
server.listen(0, '127.0.0.1', () => {
  console.log('Expo Device Hub ready')
  console.log('Local:   http://localhost:' + server.address().port + '/?token=' + token)
})
process.on('SIGTERM', () => server.close(() => process.exit(0)))
`
          yield* Effect.promise(() => prepareHubInstall(dataDir, script))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect((yield* hub.ensureReady).state).toBe('ready')
              const chunks = yield* Effect.scoped(
                Effect.gen(function* () {
                  const answer = yield* hub.openStream({ method: 'GET', path: '/vendor/serve-sim/helper/stream.avcc' })
                  expect(answer.status).toBe(200)
                  const decoder = new TextDecoder()
                  return yield* answer.chunks.pipe(
                    Stream.take(2),
                    Stream.map(chunk => decoder.decode(chunk)),
                    Stream.mkString,
                  )
                }),
              )
              expect(chunks).toBe('firstsecond')
              const aborted = yield* Effect.scoped(
                Effect.gen(function* () {
                  const answer = yield* hub.openStream({ method: 'GET', path: '/vendor/serve-sim/helper/stream.avcc' })
                  const first = yield* answer.chunks.pipe(Stream.take(1), Stream.runCollect)

                  expect(new TextDecoder().decode(first[0])).toBe('first')
                  return true
                }),
              )
              expect(aborted).toBe(true)
              const closed = yield* waitUntil(async () => {
                try {
                  await stat(closedFile)
                  return true
                } catch {
                  return false
                }
              })
              expect(closed).toBe(true)
              const refused = yield* Effect.scoped(hub.openStream({ method: 'GET', path: '/not-allowed' }))
              expect(refused.status).toBe(403)
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it('recognises only a process whose path, start time and marker all match', () => {
    const rows = parseProcessTable(
      '  123     1   123 Mon Dec 28 07:42:22 2026 /usr/bin/node /data/cli.mjs --port 0\n  456   123   456 Mon Dec 28 07:42:23 2026 /usr/bin/node /data/vendor/serve-sim/dist/serve-sim.js --detach --quiet\n',
    )
    expect(rows).toHaveLength(2)
    const hubRow = rows[0]
    const helperRow = rows[1]
    expect(hubRow).toBeDefined()
    expect(helperRow).toBeDefined()
    if (hubRow === undefined || helperRow === undefined) {
      return
    }
    const hubIdentity = {
      pid: 123,
      started: 'Mon Dec 28 07:42:22 2026',
      entryPath: '/data/cli.mjs',
      stateMarker: '/private/hub/state',
    }
    expect(isOurHubProcess(hubRow, 'node /data/cli.mjs EXPO_DEVICE_HUB_STATE_DIR=/private/hub/state HOME=/x', hubIdentity)).toBe(true)
    expect(isOurHubProcess(hubRow, 'node /data/cli.mjs HOME=/x', hubIdentity)).toBe(false)
    expect(isOurHubProcess({ ...hubRow, started: 'Mon Dec 28 07:42:23 2026' }, 'EXPO_DEVICE_HUB_STATE_DIR=/private/hub/state', hubIdentity)).toBe(false)
    expect(isOurHubProcess({ ...hubRow, command: '/usr/bin/node /other/cli.mjs' }, 'EXPO_DEVICE_HUB_STATE_DIR=/private/hub/state', hubIdentity)).toBe(false)
    const helperIdentity = {
      hubRoot: '/data',
      hubStateDir: '/private/hub/state',
      serveSimStateDir: '/private/hub/serve-sim',
    }
    expect(
      isOurHelperProcess(helperRow, 'node ... SERVE_SIM_STATE_DIR=/private/hub/serve-sim EXPO_DEVICE_HUB_STATE_DIR=/private/hub/state', helperIdentity),
    ).toBe(true)
    expect(isOurHelperProcess(helperRow, 'node ... SERVE_SIM_STATE_DIR=/other/serve-sim', helperIdentity)).toBe(false)
  })

  it.live(
    'leaves an unrelated process recorded in stale state alone',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-stale-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript()))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const unrelated = yield* Effect.sync(() => spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' }))
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              try {
                unrelated.kill('SIGKILL')
              } catch {
                return
              }
            }),
          )
          const pid = unrelated.pid ?? 0
          const started = yield* Effect.sync(() => String(execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8' })).trim())
          yield* Effect.promise(() =>
            mkdir(join(dataDir, 'hub'), { recursive: true }).then(() =>
              writeFile(
                join(dataDir, 'hub', 'process.json'),
                JSON.stringify({
                  pid,
                  started,
                  entryPath: join(dataDir, deviceToolSpecs.hub.folder, deviceToolSpecs.hub.entry),
                  hubRoot: join(dataDir, deviceToolSpecs.hub.folder, 'node_modules/expo-device-hub'),
                  hubStateDir: join(dataDir, 'hub', 'state'),
                  serveSimStateDir: join(dataDir, 'hub', 'serve-sim'),
                }),
              ),
            ),
          )
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect((yield* hub.ensureReady).state).toBe('ready')
              expect(pidAlive(pid)).toBe(true)
              expect(yield* Effect.promise(() => stat(join(dataDir, 'hub', 'process.json')).then(() => true))).toBe(true)
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'restarts with growing delay and then fails after the restart limit',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-restart-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubCrashScript))
          const path = yield* Path.Path
          let spawns = 0
          const spawner = makeNodeSpawner({
            record: call => {
              if (call.program === globalThis.process.execPath && call.args[0]?.endsWith('cli.mjs')) {
                spawns += 1
              }
            },
          })
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 30_000,
            pollIntervalMs: 25,
            restartBaseDelayMs: 40,
            restartMaxDelayMs: 80,
            maxRestarts: 2,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect((yield* hub.ensureReady).state).toBe('ready')
              const failed = yield* Stream.runHead(Stream.filter(hub.statusChanges, status => status.state === 'failed'))
              expect(failed._tag).toBe('Some')
              if (failed._tag === 'Some') {
                expect(failed.value.detail).toContain('stopped 2 times in a row')
              }
              expect(spawns).toBe(3)
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'kills the child when ensureReady is interrupted and writes process state right after spawn',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-interrupt-start-'))
          const dataDir = join(dir, 'data')
          const pidFile = join(dir, 'hub.pid')
          const script = `import fs from 'node:fs'
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
setInterval(() => {}, 1000)
`
          yield* Effect.promise(() => prepareHubInstall(dataDir, script))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          const fiber = yield* Effect.forkChild(hub.ensureReady)
          const hasPid = yield* waitUntil(async () => {
            try {
              await stat(pidFile)
              return true
            } catch {
              return false
            }
          })
          expect(hasPid).toBe(true)
          const pid = Number(yield* Effect.promise(() => readFile(pidFile, 'utf8')))
          expect(pidAlive(pid)).toBe(true)
          const stateExists = yield* waitUntil(async () => {
            try {
              await stat(join(dataDir, 'hub', 'process.json'))
              return true
            } catch {
              return false
            }
          })
          expect(stateExists).toBe(true)
          yield* Fiber.interrupt(fiber)
          const gone = yield* waitUntil(async () => !pidAlive(pid))
          expect(gone).toBe(true)
          expect(
            yield* Effect.promise(() =>
              stat(join(dataDir, 'hub', 'process.json'))
                .then(() => true)
                .catch(() => false),
            ),
          ).toBe(false)
          yield* hub.stop
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'stop cancels a hub start that is still waiting for readiness',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-stop-starting-'))
          const dataDir = join(dir, 'data')
          const pidFile = join(dir, 'hub.pid')
          const script = `import fs from 'node:fs'
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
setInterval(() => {}, 1000)
`
          yield* Effect.promise(() => prepareHubInstall(dataDir, script))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 30_000,
            pollIntervalMs: 25,
          })
          const fiber = yield* Effect.forkChild(hub.ensureReady)
          const hasPid = yield* waitUntil(async () => {
            try {
              await stat(pidFile)
              return true
            } catch {
              return false
            }
          })
          expect(hasPid).toBe(true)
          const pid = Number(yield* Effect.promise(() => readFile(pidFile, 'utf8')))
          const startedAt = yield* Clock.currentTimeMillis
          yield* hub.stop
          const elapsed = (yield* Clock.currentTimeMillis) - startedAt
          expect(elapsed).toBeLessThan(1500)
          const gone = yield* waitUntil(async () => !pidAlive(pid))
          expect(gone).toBe(true)
          const status = yield* Fiber.join(fiber)
          expect(status.state).toBe('disabled')
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'stop during the restart wait prevents the hub from starting again',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-stop-restart-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubCrashScript))
          const path = yield* Path.Path
          let spawns = 0
          const respawns = yield* Queue.unbounded<number>()
          const spawner = makeNodeSpawner({
            record: call => {
              if (call.program === globalThis.process.execPath && call.args[0]?.endsWith('cli.mjs')) {
                spawns += 1
                if (spawns > 1) {
                  Queue.offerUnsafe(respawns, spawns)
                }
              }
            },
          })
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
            restartBaseDelayMs: 300,
            restartMaxDelayMs: 600,
            maxRestarts: 3,
          })
          expect((yield* hub.ensureReady).state).toBe('ready')
          const restarting = yield* Stream.runHead(Stream.filter(hub.statusChanges, status => status.detail?.includes('Restarting') === true))
          expect(restarting._tag).toBe('Some')
          yield* hub.stop
          const extraSpawn = yield* Effect.timeoutOption(Queue.take(respawns), Duration.millis(700))
          expect(Option.isNone(extraSpawn)).toBe(true)
          expect(spawns).toBe(1)
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'call aborts its HTTP request when the caller is interrupted',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-call-abort-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript()))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const signalSeen = yield* Deferred.make<AbortSignal>()
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: async request => {
              if (request.url.endsWith('/slow')) {
                return new Promise((_resolve, reject) => {
                  if (request.signal !== undefined) {
                    void Effect.runPromise(Deferred.succeed(signalSeen, request.signal))
                    request.signal.addEventListener('abort', () => reject(new Error('aborted')))
                  }
                })
              }
              return nodeHttpRequest(request)
            },
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect((yield* hub.ensureReady).state).toBe('ready')
              const fiber = yield* Effect.forkChild(hub.call({ method: 'GET', path: '/slow' }))
              const signal = yield* Deferred.await(signalSeen)
              expect(signal.aborted).toBe(false)
              yield* Fiber.interrupt(fiber)
              expect(signal.aborted).toBe(true)
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'limits a readiness probe to the remaining start time and aborts the request',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-probe-deadline-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript()))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const signalSeen = yield* Deferred.make<AbortSignal>()
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: request => {
              if (request.signal !== undefined) {
                void Effect.runPromise(Deferred.succeed(signalSeen, request.signal))
              }
              return new Promise(() => {})
            },
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 300,
            pollIntervalMs: 25,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              const status = yield* hub.ensureReady.pipe(Effect.timeoutOption(Duration.seconds(2)))
              expect(status._tag).toBe('Some')
              if (status._tag === 'Some') {
                expect(status.value.state).toBe('failed')
              }
              const signal = yield* Deferred.await(signalSeen)
              expect(signal.aborted).toBe(true)
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'keeps the first socket message that arrives together with open',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-socket-early-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript()))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          type Listener = (event: { readonly data?: unknown }) => void
          class FakeWebSocket {
            static instances: Array<FakeWebSocket> = []
            binaryType = 'blob'
            readyState = 0
            readonly listeners = new Map<string, Array<Listener>>()
            readonly url: string
            constructor(url: string) {
              this.url = url
              FakeWebSocket.instances.push(this)
            }
            addEventListener(type: string, listener: Listener) {
              const list = this.listeners.get(type) ?? []
              list.push(listener)
              this.listeners.set(type, list)
            }
            removeEventListener(type: string, listener: Listener) {
              this.listeners.set(
                type,
                (this.listeners.get(type) ?? []).filter(existing => existing !== listener),
              )
            }
            emit(type: string, event: { readonly data?: unknown } = {}) {
              for (const listener of this.listeners.get(type) ?? []) {
                listener(event)
              }
            }
            openWithMessage(data: string) {
              this.readyState = 1
              this.emit('open')
              this.emit('message', { data })
              this.emit('close')
            }
            send() {}
            close() {
              this.readyState = 3
            }
          }
          const originalWebSocket = globalThis.WebSocket
          const restoreWebSocket = Effect.sync(() => {
            Object.defineProperty(globalThis, 'WebSocket', {
              value: originalWebSocket,
              configurable: true,
              writable: true,
            })
          })
          const installFakeWebSocket = Effect.sync(() => {
            FakeWebSocket.instances = []
            Object.defineProperty(globalThis, 'WebSocket', {
              value: FakeWebSocket,
              configurable: true,
              writable: true,
            })
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              yield* installFakeWebSocket
              expect((yield* hub.ensureReady).state).toBe('ready')
              const socketFiber = yield* Effect.forkChild(hub.openSocket({ path: '/vendor/serve-sim/helper/ws' }))
              const made = yield* waitUntil(async () => FakeWebSocket.instances.length > 0)
              expect(made).toBe(true)
              FakeWebSocket.instances[0]?.openWithMessage('first')
              const socket = yield* Fiber.join(socketFiber)
              const first = yield* socket.messages.pipe(Stream.take(1), Stream.runCollect, Effect.timeoutOption(Duration.millis(500)))
              expect(first._tag).toBe('Some')
              if (first._tag === 'Some') {
                expect(Array.from(first.value)).toEqual(['first'])
              }
            }),
            restoreWebSocket.pipe(Effect.andThen(hub.stop.pipe(Effect.ignore))),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'cleans up after a crash under the hub lock before a stop can sweep helpers',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-crash-lock-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubCrashScript))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const sweepStarted = yield* Deferred.make<void>()
          const sweepGate = yield* Deferred.make<void>()
          const active = yield* Ref.make(0)
          const maxActive = yield* Ref.make(0)
          const blocking = yield* Ref.make(false)
          const syncFs = FileSystem.FileSystem.of({ ...nodeFileSystem, realPath: value => Effect.succeed(value) })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: syncFs,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            listProcesses: () =>
              Effect.gen(function* () {
                if (!(yield* Ref.get(blocking))) {
                  return ''
                }
                const current = yield* Ref.updateAndGet(active, value => value + 1)
                yield* Ref.update(maxActive, value => Math.max(value, current))
                yield* Deferred.succeed(sweepStarted, undefined).pipe(Effect.ignore)
                yield* Deferred.await(sweepGate)
                yield* Ref.update(active, value => value - 1)

                return ''
              }),
            readEnvironment: () => Effect.succeed(''),
            killProcessGroup: () => Effect.void,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
            restartBaseDelayMs: 1000,
            restartMaxDelayMs: 2000,
            maxRestarts: 3,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect((yield* hub.ensureReady).state).toBe('ready')
              yield* Ref.set(blocking, true)
              yield* Deferred.await(sweepStarted)
              const stopping = yield* Effect.forkChild(hub.stop, { startImmediately: true })
              expect(yield* Ref.get(active)).toBe(1)
              yield* Deferred.succeed(sweepGate, undefined)
              yield* Fiber.join(stopping)
              expect(yield* Ref.get(maxActive)).toBe(1)
            }),
            Effect.gen(function* () {
              yield* Deferred.succeed(sweepGate, undefined).pipe(Effect.ignore)
              yield* hub.stop.pipe(Effect.ignore)
            }),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'sweeps detached helpers when ensureReady replaces a dead hub',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-dead-sweep-'))
          const dataDir = join(dir, 'data')
          const pidFile = join(dir, 'helper.pid')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript(false, pidFile), pidFile))
          const path = yield* Path.Path
          const baseSpawner = makeNodeSpawner()
          const hubBoxes: Array<{ alive: boolean }> = []
          const spawner = ChildProcessSpawner.make(command =>
            baseSpawner.spawn(command).pipe(
              Effect.map(handle => {
                const isHub =
                  command._tag === 'StandardCommand' &&
                  command.command === globalThis.process.execPath &&
                  typeof command.args[0] === 'string' &&
                  command.args[0].endsWith('cli.mjs')
                if (!isHub) {
                  return handle
                }
                const box = { alive: true }
                hubBoxes.push(box)
                return { ...handle, isRunning: Effect.sync(() => box.alive) }
              }),
            ),
          )
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect((yield* hub.ensureReady).state).toBe('ready')
              const exists = yield* waitUntil(async () => {
                try {
                  await readFile(pidFile, 'utf8')
                  return true
                } catch {
                  return false
                }
              })
              expect(exists).toBe(true)
              const helperPid = Number(yield* Effect.promise(() => readFile(pidFile, 'utf8')))
              expect(pidAlive(helperPid)).toBe(true)
              if (hubBoxes[0] !== undefined) {
                hubBoxes[0].alive = false
              }
              expect((yield* hub.ensureReady).state).toBe('ready')
              const gone = yield* waitUntil(async () => !pidAlive(helperPid))
              expect(gone).toBe(true)
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'stopping an instance with no running hub leaves another hub process record and helpers untouched',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-idle-stop-'))
          const dataDir = join(dir, 'data')
          const hubRoot = yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript()))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const recordPath = join(dataDir, 'hub', 'process.json')
          const record = `${JSON.stringify(
            {
              pid: 4242,
              started: 'Mon Dec 28 07:42:22 2026',
              entryPath: join(dataDir, deviceToolSpecs.hub.folder, deviceToolSpecs.hub.entry),
              hubRoot,
              hubStateDir: join(dataDir, 'hub', 'state'),
              serveSimStateDir: join(dataDir, 'hub', 'serve-sim'),
            },
            null,
            2,
          )}\n`
          yield* Effect.promise(async () => {
            await mkdir(join(dataDir, 'hub'), { recursive: true })
            await writeFile(recordPath, record)
          })
          const helperCommand = join(hubRoot, 'vendor', 'serve-sim', 'dist', 'serve-sim.js')
          const helperLine = `  456   123   456 Mon Dec 28 07:42:23 2026 /usr/bin/node ${helperCommand} --detach --quiet\n`
          const helperEnv = `SERVE_SIM_STATE_DIR=${join(dataDir, 'hub', 'serve-sim')} EXPO_DEVICE_HUB_STATE_DIR=${join(dataDir, 'hub', 'state')}`
          const killed: Array<{ readonly pgid: number; readonly signal: string }> = []
          const idle = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            listProcesses: () => Effect.succeed(helperLine),
            readEnvironment: () => Effect.succeed(helperEnv),
            killProcessGroup: (pgid, signal) =>
              Effect.sync(() => {
                killed.push({ pgid, signal })
              }),
          })
          yield* idle.stop
          const after = yield* Effect.promise(() => readFile(recordPath, 'utf8').catch(() => null))
          expect(after).toBe(record)
          expect(killed).toEqual([])
        }),
        Path.layer,
      ),
    30_000,
  )

  it.live(
    'stopping an old hub leaves a process record that names a newer hub',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => tempDir('device-hub-old-stop-'))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHubInstall(dataDir, hubReadyScript()))
          const path = yield* Path.Path
          const spawner = makeNodeSpawner()
          const tools = yield* makeRealDeviceTools({
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            npmPath: join(dir, 'missing-npm'),
          })
          const hub = yield* makeRealDeviceHub({
            tools,
            dataDir,
            fs: nodeFileSystem,
            path,
            spawner,
            nodePath: globalThis.process.execPath,
            httpRequest: nodeHttpRequest,
            httpStreamRequest: nodeHttpStreamRequest,
            readyTimeoutMs: 5000,
            pollIntervalMs: 25,
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              expect((yield* hub.ensureReady).state).toBe('ready')
              const recordPath = join(dataDir, 'hub', 'process.json')
              const newer = `${JSON.stringify(
                {
                  pid: 4242,
                  started: 'Tue Dec 29 00:00:00 2026',
                  entryPath: join(dataDir, deviceToolSpecs.hub.folder, deviceToolSpecs.hub.entry),
                  hubRoot: join(dataDir, deviceToolSpecs.hub.folder, 'node_modules', 'expo-device-hub'),
                  hubStateDir: join(dataDir, 'hub', 'state'),
                  serveSimStateDir: join(dataDir, 'hub', 'serve-sim'),
                },
                null,
                2,
              )}\n`
              yield* Effect.promise(() => writeFile(recordPath, newer))
              yield* hub.stop
              const after = yield* Effect.promise(() => readFile(recordPath, 'utf8').catch(() => null))
              expect(after).toBe(newer)
            }),
            hub.stop.pipe(Effect.ignore),
          )
        }),
        Path.layer,
      ),
    30_000,
  )
})
