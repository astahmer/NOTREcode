import { createHash } from '../support/node-sync.ts'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from '../support/node-sync.ts'
import { tmpdir } from '../support/node-sync.ts'
import { dirname, join } from '../support/node-sync.ts'
import { fileURLToPath } from '../support/node-sync.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { startLoopbackServer } from '../support/fake-hub.ts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { OperationFailed } from '@notrecode/kernel/errors'
import type { WireError } from '@notrecode/kernel/errors'
import { Context, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'
import { Base64 } from 'effect/encoding'
import { ChildProcessSpawner } from 'effect/process'
import { makeNodeSpawner, nodeFileSystem, nodeServicesLayer } from '../support/node-platform.ts'
import { DeviceOperationFailed } from '../../src/domain/device-errors.ts'
import type { DevicePlatformShape } from '../../src/server/device-platform.ts'
import { makeRealDeviceService } from '../../src/server/device-service-real.ts'
import type { RealDeviceServiceShape } from '../../src/server/device-service-real.ts'
import { deviceAgentOperations, deviceClose, deviceList, deviceOpen, deviceScreenshot } from '../../src/contracts/device-agent-operations.ts'
import { deviceCockpitSettingsSave } from '../../src/contracts/operations/settings.ts'
import { makeDevicePlatformIos } from '../../src/server/device-platform-ios.ts'
import { deviceToolSpecs } from '../../src/domain/device-tools.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'
import { AgentCommands } from '../../src/server/agent-commands.ts'
import { layerAgentCommands } from '../../src/server/agent-commands-layer.ts'
import { makeRealDeviceTools } from '../../src/server/device-tools-real.ts'
import { deviceAgentHandlerEntries, pageHandlerEntries } from '../../src/server/handlers/index.ts'
import { FAKE_IOS_DEVICE_ID, createLoopbackHub, fakeSimctlJson, startFakeIosHub } from '../support/fake-ios-hub.ts'
import { makeNodeAgentHttp } from '../support/node-agent-host.ts'
import { agentInvocation, personInvocation } from '../support/test-invocations.ts'
import { invokeAs, kernelForEntries } from '../support/handler-kernel.ts'
import { DeviceFloating, ReadFloatingParams, ReadFloatingSettings } from '../../src/ui/device-floating.ts'
import { DeviceFloatingBehavior } from '../../src/ui/device/device-floating-behavior.ts'
import { DeviceFloatingMessage } from '../../src/ui/device/device-floating-message.ts'
import { floatingPictureKey } from '../../src/ui/device/device-floating-picture.ts'
import { DeviceFloatingRequestsMount } from '../../src/ui/device/device-floating-requests.ts'
import { resetDeviceFloatingStores } from '../../src/ui/device/device-floating-store.ts'
import { floatingAspect } from '../../src/domain/device-floating-layout.ts'

const unavailableAndroid = () => Effect.fail(new DeviceOperationFailed({ message: 'Android is not used in this flow.' }))

const unusedAndroidPlatform = (): DevicePlatformShape => ({
  platform: 'android',
  availability: Effect.succeed({ available: false, reason: 'Android is not used in this flow.', listIncomplete: false }),
  list: unavailableAndroid(),
  start: () => unavailableAndroid(),
  shutDown: () => unavailableAndroid(),
  detail: () => unavailableAndroid(),
  action: () => unavailableAndroid(),
  screenshot: () => unavailableAndroid(),
  accessibility: () => unavailableAndroid(),
  eventLog: () => Stream.fail(new DeviceOperationFailed({ message: 'Android is not used in this flow.' })),
  foregroundApp: () => Stream.fail(new DeviceOperationFailed({ message: 'Android is not used in this flow.' })),
  liveFrames: () => Stream.fail(new DeviceOperationFailed({ message: 'Android is not used in this flow.' })),
  input: () => unavailableAndroid(),
})

const fakeAgentFixture = fileURLToPath(new URL('../support/fixtures/fake-agent-device.mjs', import.meta.url))
const fixtureSha256 = createHash('sha256').update(readFileSync(fakeAgentFixture)).digest('hex')
const screenshotFixture = fileURLToPath(new URL('../support/fixtures/ios/screenshot-1179.png', import.meta.url))
const project = '/work/project-a'
const threadId = 'thread-1'
const fakeDeviceId = asDeviceId(FAKE_IOS_DEVICE_ID)
const artifactId = `sha256:${'b'.repeat(64)}`
const artifactUri = `artifact:${artifactId}`

interface FakeDaemon {
  readonly port: number
  readonly close: () => Promise<void>
}

const startFakeDaemon = async (): Promise<FakeDaemon> => {
  const server = await startLoopbackServer({
    handler: (request, response) => {
      request.resume()
      request.on('end', () => {
        if (request.url === '/health') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ service: 'agent-device-daemon', version: '0.22.0' }))
          return
        }
        if (request.url === '/rpc') {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ jsonrpc: '2.0', id: null, result: { ok: true, data: {} } }))
          return
        }
        response.writeHead(404)
        response.end('not found')
      })
    },
  })
  let closed = false
  return {
    port: server.port,
    close: async () => {
      if (closed) {
        return
      }
      closed = true
      await server.close()
    },
  }
}

const PutInput = Schema.Struct({
  base64: Schema.String,
  mediaType: Schema.String,
  name: Schema.String,
  thread: Schema.optionalKey(Schema.String),
})

const MaterializeInput = Schema.Struct({
  artifactId: Schema.String,
  name: Schema.optionalKey(Schema.String),
})

const hostFailure = (operation: string, reason: string): WireError =>
  new OperationFailed({ operationId: operation, error: `${operation}: ${reason}`, hint: 'The test host refused the call.' })

const makeHost = () => {
  const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
  const puts: Array<{ readonly base64: string; readonly mediaType: string; readonly name: string; readonly thread?: string }> = []
  const service = {
    invokeEncoded: (operationId: string, input: Schema.Json) =>
      Effect.gen(function* () {
        calls.push({ operation: operationId, input })
        if (operationId === 'artifacts.put') {
          const decoded = Schema.decodeUnknownOption(PutInput)(input)
          if (Option.isNone(decoded)) {
            return yield* Effect.fail(hostFailure(operationId, 'invalid input'))
          }
          puts.push(decoded.value)
          return {
            id: artifactId,
            uri: artifactUri,
            mediaType: decoded.value.mediaType,
            size: readFileSync(screenshotFixture).byteLength,
            name: decoded.value.name,
            createdAt: 1,
            createdBy: { id: 'agent:test', kind: 'agent' },
            thread: decoded.value.thread ?? null,
            pinned: false,
            expiresAt: null,
          }
        }
        if (operationId === 'artifacts.materialize') {
          const decoded = Schema.decodeUnknownOption(MaterializeInput)(input)
          if (Option.isNone(decoded)) {
            return yield* Effect.fail(hostFailure(operationId, 'invalid input'))
          }
          if (decoded.value.artifactId !== artifactId) {
            return yield* Effect.fail(hostFailure(operationId, 'unknown artifact'))
          }
          return { path: '.notrecode/uploads/hash-device-screenshot.png', bytes: readFileSync(screenshotFixture).byteLength }
        }
        if (operationId === 'workspace.root') {
          return { root: '/tmp/fake-workspace' }
        }
        return yield* Effect.fail(hostFailure(operationId, 'unknown operation'))
      }),
  }
  // SAFETY: the tests drive device agent handlers, which only call invokeEncoded on the kernel service.
  return { calls, puts, layer: Layer.succeed(Kernel, service as unknown as KernelShape) }
}

const AgentLogLine = Schema.Struct({ kind: Schema.optionalKey(Schema.String) })
const decodeAgentLogLine = Schema.decodeUnknownOption(Schema.fromJsonString(AgentLogLine))
type AgentLogEntry = typeof AgentLogLine.Type

const agentLog = (logPath: string): ReadonlyArray<AgentLogEntry> => {
  if (!existsSync(logPath)) {
    return []
  }
  return readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .flatMap(line => {
      const decoded = decodeAgentLogLine(line)
      return Option.isSome(decoded) ? [decoded.value] : []
    })
}

const parseTagOf = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && '_tag' in value && typeof value._tag === 'string' ? value._tag : undefined

const agentInProject = (thread: string) => {
  const base = agentInvocation(thread)
  return { ...base, scope: { ...base.scope, project } }
}

interface Flow {
  readonly service: RealDeviceServiceShape
  readonly kernel: ReturnType<typeof kernelForEntries>
  readonly host: ReturnType<typeof makeHost>
  readonly commands: AgentCommands['Service']
  readonly logPath: string
  readonly agentEntryPath: string
}

const withFlow = <A, E, R>(body: (flow: Flow) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'device-agent-flow-'))),
        path => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const dataDir = join(dir, 'data')
      const agentDestination = join(dataDir, deviceToolSpecs.agent.folder)
      const agentEntryPath = join(agentDestination, deviceToolSpecs.agent.entry)
      const logPath = join(dir, 'fake-agent.jsonl')
      const binDir = join(dir, 'bin')
      yield* Effect.sync(() => {
        mkdirSync(agentDestination, { recursive: true })
        mkdirSync(dirname(agentEntryPath), { recursive: true })
        copyFileSync(fakeAgentFixture, agentEntryPath)
        writeFileSync(join(agentDestination, '.install-complete'), deviceToolSpecs.agent.version)
        mkdirSync(binDir, { recursive: true })
        writeFileSync(join(binDir, 'xcrun'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      })

      const fakeHub = yield* Effect.acquireRelease(
        Effect.promise(() => startFakeIosHub()),
        hub => Effect.promise(() => hub.close()),
      )
      const daemon = yield* Effect.acquireRelease(
        Effect.promise(() => startFakeDaemon()),
        running => Effect.promise(() => running.close()),
      )
      const env = {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        HOME: process.env['HOME'] ?? '/tmp',
        TMPDIR: process.env['TMPDIR'] ?? '/tmp',
        FAKE_AGENT_DEVICE_LOG: logPath,
        FAKE_AGENT_DAEMON_PORT: String(daemon.port),
        FAKE_AGENT_DAEMON_TOKEN: 'secret-token-123',
        FAKE_AGENT_DAEMON_PID: String(process.pid),
      }
      const path = yield* Path.Path
      const spawner = makeNodeSpawner()
      const baseServices = Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, nodeFileSystem),
        Path.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      )
      const tools = yield* makeRealDeviceTools({
        dataDir,
        fs: nodeFileSystem,
        path,
        spawner,
        nodePath: globalThis.process.execPath,
        npmPath: join(dir, 'missing-npm'),
      })
      const agentLayer = layerAgentCommands({
        dataDir,
        agentEntryPath: tools.entryPath('agent'),
        env,
        http: makeNodeAgentHttp(),
        recordedIosHelperSha256: fixtureSha256,
        timeouts: {
          daemonStartMs: 3000,
          pollMs: 5,
          healthMs: 500,
          rpcMs: 1000,
          daemonStopMs: 2000,
          startupCloseMs: 500,
        },
      })
      const commands = yield* Effect.gen(function* () {
        const context = yield* Layer.build(agentLayer.pipe(Layer.provide(baseServices)))

        return Context.get(context, AgentCommands)
      })
      const platformIos = yield* makeDevicePlatformIos(createLoopbackHub(fakeHub.baseUrl), {
        platform: 'darwin',
        env: { PATH: binDir },
        runner: {
          run: (command, args) =>
            Effect.succeed({
              stdout: command === 'xcrun' && args[0] === 'simctl' && args[1] === 'list' ? JSON.stringify(fakeSimctlJson()) : '',
              stderr: '',
              exitCode: 0,
              signal: null,
            }),
        },
      })
      const platformAndroid = unusedAndroidPlatform()
      const service = yield* makeRealDeviceService({
        dataDir,
        fs: nodeFileSystem,
        path,
        tools,
        hub: createLoopbackHub(fakeHub.baseUrl),
        platformIos,
        platformAndroid,
        agentCommands: commands,
      })
      yield* Effect.addFinalizer(() => service.stop.pipe(Effect.ignore))
      const host = makeHost()
      const hostedAgentEntries = (yield* deviceAgentHandlerEntries(service)).map(entry => ({
        ...entry,
        invoke: (input: Parameters<typeof entry.invoke>[0]) => entry.invoke(input).pipe(Effect.provide(host.layer)),
      }))
      const kernel = kernelForEntries([...pageHandlerEntries(service), ...hostedAgentEntries])
      return yield* body({ service, kernel, host, commands, logPath, agentEntryPath })
    }),
  ).pipe(Effect.provide(nodeServicesLayer))

const enableDevices = (kernel: ReturnType<typeof kernelForEntries>, agentAccess: boolean) =>
  invokeAs(kernel, personInvocation, deviceCockpitSettingsSave, { useDevices: true, agentAccess, autoShowFloating: true })

describe('agent device flow with a fake hub and a fake agent program', () => {
  it.effect('opens a device through the kernel, shows the floating window without focus, and delivers the screenshot as an artifact', () =>
    withFlow(({ service, kernel, host, commands, logPath }) =>
      Effect.gen(function* () {
        resetDeviceFloatingStores()
        yield* enableDevices(kernel, true)
        const baseline = yield* service.state
        const invocation = agentInProject(threadId)
        const s = yield* HtmlScene.make(DeviceFloating, {})
        s.resolve(ReadFloatingParams, DeviceFloatingMessage.Configured({ threadId }))
        s.expectMount(DeviceFloatingRequestsMount({ threadId, floating: false }))
        s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: baseline }))
        s.expect(Locator.attr('data-floating-preview')).toBeAbsent()

        const opened = yield* invokeAs(kernel, invocation, deviceOpen, { deviceId: fakeDeviceId })
        expect(opened.device).toMatchObject({ id: FAKE_IOS_DEVICE_ID, platform: 'ios', booted: true })
        expect(opened.guide).toContain(opened.command)
        expect(existsSync(opened.command)).toBe(true)
        expect((yield* commands.active).map(binding => binding.command)).toEqual([opened.command])
        expect(agentLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(1)

        const state = yield* service.state
        expect(state.sessions).toMatchObject([{ threadId, deviceId: FAKE_IOS_DEVICE_ID, platform: 'ios', openedBy: 'agent' }])
        const session = state.sessions.find(candidate => candidate.threadId === threadId && candidate.deviceId === fakeDeviceId)
        expect(session).toBeDefined()
        if (session === undefined) {
          return
        }
        s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state }))
        s.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsRead({ requestId: 1, sessions: [session], autoShowFloating: true }))
        s.expectMount(
          DeviceFloatingBehavior({
            pictureKey: floatingPictureKey(threadId, `ios:${FAKE_IOS_DEVICE_ID}`),
            aspect: floatingAspect('ios'),
            rect: null,
            pillOpen: false,
          }),
        )
        s.mounted(DeviceFloatingBehavior, DeviceFloatingMessage.WindowBounds({ bounds: { left: 40, top: 60, width: 1000, height: 700 } }))
        s.expect(Locator.attr('data-floating-preview'))
          .toExist()
          .expect(Locator.attr('data-floating-device-key', `ios:${FAKE_IOS_DEVICE_ID}`))
          .toExist()
        s.expect(Locator.attr('autofocus')).toBeAbsent()
        s.expect(Locator.tag('dialog')).toBeAbsent()
        s.expect(HtmlLocator.role('button', { name: 'Open preview in right panel' })).toExist()
        expect(s.current.pending).toEqual([])
        expect(s.current.emitted).toEqual([])

        const answer = yield* invokeAs(kernel, invocation, deviceScreenshot, {})
        const expectedPng = new Uint8Array(readFileSync(screenshotFixture))
        expect(answer).toEqual({
          uri: artifactUri,
          path: '/tmp/fake-workspace/.notrecode/uploads/hash-device-screenshot.png',
          mediaType: 'image/png',
          width: 1179,
          height: 2556,
        })
        expect(host.puts).toHaveLength(1)
        expect(host.puts[0]).toMatchObject({ mediaType: 'image/png', name: 'device-screenshot.png', thread: threadId })
        expect(host.puts[0]?.base64).toBe(Base64.encode(expectedPng))
        expect(host.calls.filter(entry => entry.operation === 'artifacts.put')).toHaveLength(1)
        expect(host.calls.filter(entry => entry.operation === 'artifacts.materialize')).toHaveLength(1)
        expect(host.calls.filter(entry => entry.operation === 'workspace.root')).toHaveLength(1)
      }),
    ),
  )

  it.effect('refuses every agent operation after agent access is switched off and stops the command without running the program', () =>
    withFlow(({ service, kernel, commands, logPath }) =>
      Effect.gen(function* () {
        yield* enableDevices(kernel, true)
        const invocation = agentInProject(threadId)
        const opened = yield* invokeAs(kernel, invocation, deviceOpen, { deviceId: fakeDeviceId })
        expect(existsSync(opened.command)).toBe(true)
        expect(agentLog(logPath).filter(entry => entry.kind === 'devices')).toHaveLength(1)

        yield* invokeAs(kernel, personInvocation, deviceCockpitSettingsSave, { agentAccess: false })
        expect(existsSync(opened.command)).toBe(false)
        expect(yield* commands.active).toEqual([])

        const refused = [
          yield* Effect.flip(invokeAs(kernel, invocation, deviceList, {})),
          yield* Effect.flip(invokeAs(kernel, invocation, deviceOpen, { deviceId: fakeDeviceId })),
          yield* Effect.flip(invokeAs(kernel, invocation, deviceScreenshot, { deviceId: fakeDeviceId })),
          yield* Effect.flip(invokeAs(kernel, invocation, deviceClose, { deviceId: fakeDeviceId })),
        ]
        expect(refused.map(parseTagOf)).toEqual(deviceAgentOperations.map(() => 'AgentAccessOff'))
        const log = agentLog(logPath)
        expect(log.filter(entry => entry.kind === 'command')).toEqual([])
        expect(log.filter(entry => entry.kind === 'devices')).toHaveLength(1)
        expect(log.filter(entry => entry.kind === 'daemon-stop')).toHaveLength(1)
        expect((yield* service.state).sessions).toHaveLength(1)
      }),
    ),
  )
})
