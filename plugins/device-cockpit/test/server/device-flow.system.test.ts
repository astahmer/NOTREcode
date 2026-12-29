import { describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Path, Stream } from 'effect'
import { chmod, copyFile, mkdir, mkdtemp, writeFile } from '../support/node-sync.ts'
import { join } from '../support/node-sync.ts'
import { nodeHttpRequest, nodeHttpStreamRequest } from '../support/node-http.ts'
import { makeNodeSpawner, nodeFileSystem, nodeServicesLayer } from '../support/node-platform.ts'
import { deviceCockpitLiveTicket } from '../../src/contracts/operations/live-ticket.ts'
import { deviceCockpitLiveVideo } from '../../src/contracts/operations/live-video.ts'
import { deviceCockpitClose, deviceCockpitOpen, deviceCockpitShutdown } from '../../src/contracts/operations/sessions.ts'
import { deviceCockpitSettingsSave } from '../../src/contracts/operations/settings.ts'
import { deviceCockpitStateRefresh, deviceCockpitStateWatch } from '../../src/contracts/operations/state.ts'
import { deviceToolSpecs } from '../../src/domain/device-tools.ts'
import { decodeLiveFrameChunk } from '../../src/domain/device-live.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'
import { makeFakeAgentCommands } from '../support/fake-agent-commands.ts'
import { invokeAs, kernelForEntries, streamAs } from '../support/handler-kernel.ts'
import { personInvocation, serviceInvocation } from '../support/test-invocations.ts'
import { makeDevicePlatformIos } from '../../src/server/device-platform-ios.ts'
import { makeRealDeviceHub } from '../../src/server/device-hub-real.ts'
import { makeRealDeviceService } from '../../src/server/device-service-real.ts'
import { makeRealDeviceTools } from '../../src/server/device-tools-real.ts'
import { pageHandlerEntries } from '../../src/server/handlers/index.ts'

const DEVICE_ID = '11111111-1111-4111-8111-111111111111'
const SIMCTL_JSON = JSON.stringify({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-17-5': [{ udid: DEVICE_ID, name: 'Demo iPhone', state: 'Shutdown', isAvailable: true }],
  },
})

const hubScript = `import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const token = 'flow-token-123'
const deviceId = ${JSON.stringify(DEVICE_ID)}
const avcc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'avcc.bin'))
let booted = false
const json = (response, status, value) => {
  const bytes = Buffer.from(JSON.stringify(value))
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': String(bytes.length) })
  response.end(bytes)
}
const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1')
  if (request.headers.authorization !== 'Bearer ' + token) {
    json(response, 401, { ok: false })
    return
  }
  const chunks = []
  request.on('data', chunk => chunks.push(chunk))
  request.on('end', () => {
    if (request.method === 'GET' && url.pathname === '/api/devices') {
      json(response, 200, {
        simulators: [{ id: deviceId, name: 'Demo iPhone', version: 'iOS 17.5', platform: 'ios', booted, physical: false, supported: true }],
        emulators: [],
        errors: [],
      })
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/devices/boot') {
      booted = true
      json(response, 200, { ok: true, id: deviceId, errors: [] })
      return
    }
    if (request.method === 'POST' && url.pathname === '/vendor/serve-sim/grid/api/start') {
      json(response, 200, { ok: true })
      return
    }
    if (request.method === 'POST' && url.pathname === '/vendor/serve-sim/grid/api/shutdown') {
      booted = false
      json(response, 200, { ok: true })
      return
    }
    if (request.method === 'GET' && url.pathname === '/vendor/serve-sim/helper/' + deviceId + '/config') {
      json(response, 200, {
        width: 1180,
        height: 2556,
        orientation: 'portrait',
        screenOrientation: 'portrait',
        deviceOrientation: 'portrait',
        inputUnavailable: false,
        keyboardUnavailable: false,
        screenId: 1,
      })
      return
    }
    if (request.method === 'GET' && url.pathname === '/vendor/serve-sim/helper/' + deviceId + '/stream.avcc') {
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end(avcc)
      return
    }
    json(response, 404, { ok: false })
  })
})
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port
  console.log('Expo Device Hub ready')
  console.log('')
  console.log('Local:   http://localhost:' + port + '/?token=' + token)
})
process.on('SIGTERM', () => {
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 150).unref()
})
`

const prepareHub = async (dataDir: string) => {
  const hubRoot = join(dataDir, deviceToolSpecs.hub.folder)
  const serverDir = join(hubRoot, 'node_modules', 'expo-device-hub', 'dist', 'server')
  await mkdir(serverDir, { recursive: true })
  await writeFile(join(hubRoot, '.install-complete'), deviceToolSpecs.hub.version)
  await writeFile(join(serverDir, 'cli.mjs'), hubScript)
  await copyFile(new URL('../support/fixtures/ios/avcc-first-frames.bin', import.meta.url), join(serverDir, 'avcc.bin'))
}

const prepareXcrun = async (binDir: string) => {
  await mkdir(binDir, { recursive: true })
  await writeFile(join(binDir, 'xcrun'), '#!/bin/sh\nexit 0\n')
  await chmod(join(binDir, 'xcrun'), 0o755)
}

describe('real device flow from page operations to a fake hub process', () => {
  it.live(
    'opens Demo iPhone, streams its first frames, closes it and shuts it down',
    () =>
      Effect.provide(
        Effect.gen(function* () {
          const dir = yield* Effect.promise(() => mkdtemp(join('/tmp', 'device-flow-')))
          const dataDir = join(dir, 'data')
          yield* Effect.promise(() => prepareHub(dataDir))
          const binDir = join(dir, 'bin')
          yield* Effect.promise(() => prepareXcrun(binDir))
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
          const platformIos = yield* makeDevicePlatformIos(hub, {
            platform: 'darwin',
            env: { PATH: binDir },
            runner: {
              run: (command, args) =>
                Effect.succeed({
                  stdout: command === 'xcrun' && args[0] === 'simctl' && args[1] === 'list' ? SIMCTL_JSON : '',
                  stderr: '',
                  exitCode: 0,
                  signal: null,
                }),
            },
            hubEntryPath: () =>
              Effect.map(tools.entryPath('hub'), entry => (entry === null ? null : join(dataDir, deviceToolSpecs.hub.folder, deviceToolSpecs.hub.entry))),
          })
          const service = yield* makeRealDeviceService({
            dataDir,
            fs: nodeFileSystem,
            path,
            tools,
            hub,
            platformIos,
            platformAndroid: {
              ...platformIos,
              platform: 'android',
              availability: Effect.succeed({ available: false, reason: 'Android SDK was not found.', listIncomplete: false }),
              list: Effect.succeed({ devices: [], incomplete: false, detail: null }),
            },
            agentCommands: yield* makeFakeAgentCommands(),
          })
          yield* Effect.ensuring(
            Effect.gen(function* () {
              const kernel = kernelForEntries(pageHandlerEntries(service))
              yield* invokeAs(kernel, personInvocation, deviceCockpitSettingsSave, { useDevices: true })
              const first = yield* Stream.runCollect(Stream.take(streamAs(kernel, personInvocation, deviceCockpitStateWatch, {}), 1))
              expect(Array.from(first)[0]?.service.state).toBe('idle')
              const listed = yield* invokeAs(kernel, personInvocation, deviceCockpitStateRefresh, {})
              expect(listed.service).toEqual({ state: 'ready', detail: null })
              expect(listed.devices).toContainEqual(expect.objectContaining({ id: DEVICE_ID, name: 'Demo iPhone', booted: false }))

              const session = yield* invokeAs(kernel, personInvocation, deviceCockpitOpen, {
                threadId: 'thread-1',
                deviceId: asDeviceId(DEVICE_ID),
                platform: 'ios',
              })
              expect(session).toMatchObject({ threadId: 'thread-1', deviceId: DEVICE_ID, platform: 'ios', openedBy: 'person' })
              const ticket = yield* invokeAs(kernel, personInvocation, deviceCockpitLiveTicket, {
                threadId: 'thread-1',
                deviceId: asDeviceId(DEVICE_ID),
                media: 'h264',
              })
              const chunks = Array.from(
                yield* Fiber.join(
                  yield* Effect.forkChild(
                    Stream.runCollect(Stream.take(streamAs(kernel, serviceInvocation, deviceCockpitLiveVideo, { ticket: ticket.ticket }), 4)),
                  ),
                ),
              )
              let rest: Uint8Array = new Uint8Array(0)
              const frames = []
              for (const chunk of chunks) {
                const step = decodeLiveFrameChunk(rest, chunk)
                expect(step.error).toBeNull()
                frames.push(...step.frames)
                rest = step.rest
              }
              expect(frames.map(frame => frame._tag)).toEqual(['screen', 'jpeg', 'decoder', 'key'])

              expect(yield* invokeAs(kernel, personInvocation, deviceCockpitClose, { threadId: 'thread-1', deviceId: asDeviceId(DEVICE_ID) })).toEqual({
                closedSessions: 1,
                poweredOff: false,
              })
              expect(yield* invokeAs(kernel, personInvocation, deviceCockpitShutdown, { deviceId: asDeviceId(DEVICE_ID), platform: 'ios' })).toEqual({
                poweredOff: true,
              })
              const stopped = yield* invokeAs(kernel, personInvocation, deviceCockpitStateRefresh, {})
              expect(stopped.devices.find(device => device.id === DEVICE_ID)?.booted).toBe(false)
            }),
            service.stop.pipe(Effect.ignore),
          )
        }),
        nodeServicesLayer,
      ),
    30_000,
  )
})
