import { readFileSync, rmSync } from '../support/node-sync.ts'
import { isAbsolute } from '../support/node-sync.ts'
import { describe, expect, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import type { Invocation } from '@notrecode/kernel/invocation'
import type { OperationDef } from '@notrecode/kernel/operation'
import { OperationDenied, OperationFailed } from '@notrecode/kernel/errors'
import type { WireError } from '@notrecode/kernel/errors'
import { Deferred, Duration, Effect, Fiber, FileSystem, Layer, Option, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { Base64 } from 'effect/encoding'
import { deviceAgentOperations, deviceClose, deviceList, deviceOpen, deviceScreenshot } from '../../src/contracts/device-agent-operations.ts'
import { defaultDeviceCockpitSettings } from '../../src/domain/device-settings.ts'
import type { DeviceCockpitSettings } from '../../src/domain/device-settings.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'
import { deviceAgentExposures } from '../../src/exposures/agent.ts'
import { nodeFileSystem } from '../support/node-platform.ts'
import { makeFakeDeviceService } from '../support/fake-device-service.ts'
import { fakeScreenshotPngFixture } from '../support/fake-live-fixture.ts'
import { agentInvocation } from '../support/test-invocations.ts'
import { invokeAs, kernelForEntries } from '../support/handler-kernel.ts'
import type { FakeKernelClient } from '../support/views/testing/fake-kernel-client.ts'
import { filterDeviceAgentExposuresForCaller } from '../../src/server/device-agent-exposure.ts'
import type { DeviceServiceShape } from '../../src/server/device-service.ts'
import { deviceAgentHandlerEntries } from '../../src/server/handlers/index.ts'

const parseTagOf = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && '_tag' in value && typeof value._tag === 'string' ? value._tag : undefined

const iosPhone = asDeviceId('fake-ios-phone')
const iosTablet = asDeviceId('fake-ios-tablet')
const projectA = '/work/project-a'
const projectB = '/work/project-b'

interface HostThread {
  readonly id: string
  readonly title: string
  readonly project: string | null
}

interface HostState {
  readonly threads: Map<string, HostThread>
  readonly activeThreads: Set<string>
  readonly unreadableRuns: Set<string>
  readonly calls: Array<{ readonly operation: string; readonly input: unknown }>
  readonly puts: Array<{ readonly base64: string; readonly mediaType: string; readonly name: string; readonly thread?: string }>
  readonly failures: Map<string, WireError>
  readonly service: KernelShape
  readonly layer: Layer.Layer<Kernel>
}

const ThreadInput = Schema.Struct({ thread: Schema.String })
const RunsInput = Schema.Struct({
  threadId: Schema.String,
  states: Schema.Array(Schema.String),
  limit: Schema.Int,
})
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

const hostFailure = (operation: string, reason: string, error?: unknown): Effect.Effect<never, WireError> =>
  Effect.fail(new OperationFailed({ operationId: operation, error: error ?? `${operation}: ${reason}`, hint: 'The test host refused the call.' }))

const operationDenied = (operationId: string, reason: string): WireError =>
  new OperationDenied({ operationId, reason, by: 'host', hint: 'The test host denied the call.' })

const operationOf = (entry: { readonly _tag: string; readonly operation?: string; readonly uri?: string }): string => entry.operation ?? entry.uri ?? ''

const makeHost = (): HostState => {
  const threads = new Map<string, HostThread>()
  const activeThreads = new Set<string>()
  const unreadableRuns = new Set<string>()
  const calls: HostState['calls'] = []
  const puts: HostState['puts'] = []
  const failures = new Map<string, WireError>()
  const artifactId = `sha256:${'a'.repeat(64)}`
  const uri = `artifact:${artifactId}`
  // SAFETY: the tests drive device agent handlers, which only call invokeEncoded on the kernel service.
  const service = {
    invokeEncoded: (operationId: string, input: Schema.Json) =>
      Effect.gen(function* () {
        calls.push({ operation: operationId, input })
        const failure = failures.get(operationId)
        if (failure !== undefined) {
          return yield* Effect.fail(failure)
        }
        if (operationId === 'threads.get') {
          const decoded = Schema.decodeUnknownOption(ThreadInput)(input)
          if (Option.isNone(decoded)) {
            return yield* hostFailure(operationId, 'invalid input')
          }
          const thread = threads.get(decoded.value.thread)
          if (thread === undefined) {
            return yield* hostFailure(operationId, 'thread not found', { _tag: 'ThreadNotFound', thread: decoded.value.thread })
          }
          return { id: thread.id, title: thread.title, project: thread.project }
        }
        if (operationId === 'runs.list') {
          const decoded = Schema.decodeUnknownOption(RunsInput)(input)
          if (Option.isNone(decoded)) {
            return yield* hostFailure(operationId, 'invalid input')
          }
          if (unreadableRuns.has(decoded.value.threadId)) {
            return yield* hostFailure(operationId, 'runs unreadable')
          }
          return activeThreads.has(decoded.value.threadId) ? [{ id: 'run-1', state: 'running' }] : []
        }
        if (operationId === 'artifacts.put') {
          const decoded = Schema.decodeUnknownOption(PutInput)(input)
          if (Option.isNone(decoded)) {
            return yield* hostFailure(operationId, 'invalid input')
          }
          puts.push(decoded.value)
          return {
            id: artifactId,
            uri,
            mediaType: decoded.value.mediaType,
            size: fakeScreenshotPngFixture.byteLength,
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
            return yield* hostFailure(operationId, 'invalid input')
          }
          if (decoded.value.artifactId !== artifactId) {
            return yield* hostFailure(operationId, 'unknown artifact')
          }
          return { path: '.notrecode/uploads/hash-device-screenshot.png', bytes: fakeScreenshotPngFixture.byteLength }
        }
        if (operationId === 'workspace.root') {
          return { root: '/tmp/fake-workspace' }
        }
        return yield* hostFailure(operationId, 'unknown operation')
      }),
  } as unknown as KernelShape
  return {
    threads,
    activeThreads,
    unreadableRuns,
    calls,
    puts,
    failures,
    service,
    layer: Layer.succeed(Kernel, service),
  }
}

const agentInThread = (threadId: string, project: string | undefined): Invocation => {
  const base = agentInvocation(threadId)
  return project === undefined ? base : { ...base, scope: { ...base.scope, project } }
}

const setup = (host: HostState, settings?: Partial<DeviceCockpitSettings>) =>
  Effect.gen(function* () {
    const service = yield* makeFakeDeviceService()
    if (settings !== undefined) {
      yield* service.saveSettings(settings)
    }
    const entries = yield* deviceAgentHandlerEntries(service).pipe(Effect.provideService(FileSystem.FileSystem, nodeFileSystem))

    const hostedEntries = entries.map(entry => ({
      ...entry,
      invoke: (input: Parameters<typeof entry.invoke>[0]) => entry.invoke(input).pipe(Effect.provide(host.layer)),
    }))
    return { service, entries, kernel: kernelForEntries(hostedEntries) }
  })

const call = <I, O, E>(host: HostState, kernel: FakeKernelClient, invocation: Invocation, operation: OperationDef<I, O, E, 'query' | 'mutation'>, input: I) =>
  invokeAs(kernel, invocation, operation, input).pipe(Effect.provide(host.layer))

const expectRefusedList = (host: HostState, settings: Partial<DeviceCockpitSettings>, invocation: Invocation, expectedTag: string) =>
  Effect.gen(function* () {
    const { kernel } = yield* setup(host, settings)
    for (const operation of deviceAgentOperations) {
      const result: Effect.Effect<unknown, unknown> =
        operation.id === deviceList.id
          ? call(host, kernel, invocation, deviceList, {})
          : operation.id === deviceOpen.id
            ? call(host, kernel, invocation, deviceOpen, { deviceId: iosPhone })
            : operation.id === deviceScreenshot.id
              ? call(host, kernel, invocation, deviceScreenshot, { deviceId: iosPhone })
              : call(host, kernel, invocation, deviceClose, { deviceId: iosPhone, shutdown: true })
      const error = yield* Effect.flip(result)
      expect(parseTagOf(error)).toBe(expectedTag)
    }
  })

describe('agent device operations', () => {
  it.effect('refuses every agent operation when devices are off', () =>
    Effect.gen(function* () {
      const host = makeHost()
      yield* expectRefusedList(host, {}, agentInThread('thread-1', projectA), 'DevicesOff')
      expect(host.calls).toEqual([])
    }),
  )

  it.effect('refuses every agent operation when agent access or the project choice is off, or the project is unknown', () =>
    Effect.gen(function* () {
      const off = makeHost()
      yield* expectRefusedList(off, { useDevices: true }, agentInThread('thread-1', projectA), 'AgentAccessOff')
      const offWithoutThread = makeHost()
      yield* expectRefusedList(offWithoutThread, { useDevices: true }, { ...agentInvocation(), scope: {} }, 'AgentAccessOff')
      yield* expectRefusedList(offWithoutThread, { useDevices: true }, { ...agentInvocation(), scope: { thread: '' } }, 'AgentAccessOff')
      const projectOff = makeHost()
      yield* expectRefusedList(
        projectOff,
        { useDevices: true, agentAccess: true, projectAgentAccess: { [projectA]: false } },
        agentInThread('thread-1', projectA),
        'AgentAccessOff',
      )
      const unknown = makeHost()
      unknown.threads.set('thread-1', { id: 'thread-1', title: 'No project', project: null })
      yield* expectRefusedList(
        unknown,
        { useDevices: true, agentAccess: true, projectAgentAccess: { [projectA]: false } },
        agentInThread('thread-1', undefined),
        'AgentAccessOff',
      )
    }),
  )

  it.effect('lets the project choice override the general switch', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const { kernel } = yield* setup(host, {
        useDevices: true,
        agentAccess: false,
        projectAgentAccess: { [projectA]: true, [projectB]: false },
      })
      const listed = yield* call(host, kernel, agentInThread('thread-1', projectA), deviceList, {})
      expect(listed.devices).toHaveLength(5)
      const refused = yield* Effect.flip(call(host, kernel, agentInThread('thread-2', projectB), deviceClose, {}))
      expect(parseTagOf(refused)).toBe('AgentAccessOff')
    }),
  )

  it.effect('refuses malformed agent input before decoding when access is off and decodes it with a typed error when access is on', () =>
    Effect.gen(function* () {
      const offHost = makeHost()
      const off = yield* setup(offHost, {})
      const offEntry = off.entries.find(entry => entry.operation.id === deviceOpen.id)
      expect(offEntry).toBeDefined()
      if (offEntry === undefined) {
        return
      }
      const offError = yield* Effect.flip(
        withInvocation(agentInThread('thread-1', projectA))(offEntry.invoke({ deviceId: 123 })).pipe(Effect.provide(offHost.layer)),
      )
      expect(parseTagOf(offError)).toBe('DevicesOff')

      const onHost = makeHost()
      const on = yield* setup(onHost, { useDevices: true, agentAccess: true })
      const onEntry = on.entries.find(entry => entry.operation.id === deviceOpen.id)
      expect(onEntry).toBeDefined()
      if (onEntry === undefined) {
        return
      }
      const onError = yield* Effect.flip(
        withInvocation(agentInThread('thread-1', projectA))(onEntry.invoke({ deviceId: 123 })).pipe(Effect.provide(onHost.layer)),
      )
      expect(parseTagOf(onError)).toBe('DeviceInputInvalid')
    }),
  )

  it.effect('gives a new command after access is switched off and on while the device stays open', () =>
    Effect.gen(function* () {
      const host = makeHost()
      host.threads.set('thread-1', { id: 'thread-1', title: 'Build the app', project: projectA })
      const { service, kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      const invocation = agentInThread('thread-1', projectA)
      const first = yield* call(host, kernel, invocation, deviceOpen, { deviceId: iosPhone })
      expect(yield* service.agentCommands.active).toHaveLength(1)
      yield* service.saveSettings({ agentAccess: false })
      expect(yield* service.agentCommands.active).toEqual([])
      expect((yield* service.state).sessions).toHaveLength(1)
      yield* service.saveSettings({ agentAccess: true })
      const second = yield* call(host, kernel, invocation, deviceOpen, { deviceId: iosPhone })
      expect(second.command).not.toBe(first.command)
      expect((yield* service.agentCommands.active).map(binding => binding.command)).toEqual([second.command])
      expect(second.guide).toContain(second.command)
    }),
  )

  it.effect('warns the later of two concurrent opens on the same device', () =>
    Effect.gen(function* () {
      const host = makeHost()
      host.threads.set('thread-1', { id: 'thread-1', title: 'Build the app', project: projectA })
      host.threads.set('thread-2', { id: 'thread-2', title: 'Run tests', project: projectA })
      host.activeThreads.add('thread-1')
      host.activeThreads.add('thread-2')
      const { kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      const [first, second] = yield* Effect.all(
        [
          call(host, kernel, agentInThread('thread-1', projectA), deviceOpen, { deviceId: iosPhone }),
          call(host, kernel, agentInThread('thread-2', projectA), deviceOpen, { deviceId: iosPhone }),
        ],
        { concurrency: 'unbounded' },
      )
      expect([first.guide, second.guide].some(guide => guide.includes('also has this device open'))).toBe(true)
    }),
  )

  it.effect('ends a command when the device closes during a slow daemon start', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const { service } = yield* setup(host, { useDevices: true, agentAccess: true })
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const create = service.agentCommands.create
      const slowService: DeviceServiceShape = {
        ...service,
        agentCommands: {
          ...service.agentCommands,
          create: target =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
              return yield* create(target)
            }),
        },
      }
      const entries = yield* deviceAgentHandlerEntries(slowService).pipe(Effect.provideService(FileSystem.FileSystem, nodeFileSystem))
      const hosted = entries.map(entry => ({
        ...entry,
        invoke: (input: Parameters<typeof entry.invoke>[0]) => entry.invoke(input).pipe(Effect.provide(host.layer)),
      }))
      const kernel = kernelForEntries(hosted)
      const opening = yield* Effect.forkChild(call(host, kernel, agentInThread('thread-1', projectA), deviceOpen, { deviceId: iosPhone }))
      yield* Deferred.await(started)
      expect((yield* service.state).sessions).toHaveLength(1)
      yield* service.close({ threadId: 'thread-1', deviceId: iosPhone })
      expect((yield* service.state).sessions).toEqual([])
      yield* Deferred.succeed(release, undefined)
      const error = yield* Effect.flip(Fiber.join(opening))
      expect(parseTagOf(error)).toBe('DeviceOperationFailed')
      expect(error).toMatchObject({ message: expect.stringContaining('closed while device_open was preparing it') })
      expect(yield* slowService.agentCommands.active).toEqual([])
    }),
  )

  it.effect('refuses after a held open when agent access is switched off and leaves no active command', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const { service, kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      yield* service.setStartBehavior({ delayMs: 5000 })
      const opening = yield* Effect.forkChild(call(host, kernel, agentInThread('thread-1', projectA), deviceOpen, { deviceId: iosTablet }))
      yield* TestClock.adjust(Duration.millis(100))
      expect((yield* service.state).starting).toHaveLength(1)
      yield* service.saveSettings({ agentAccess: false })
      yield* TestClock.adjust(Duration.millis(5000))
      const error = yield* Effect.flip(Fiber.join(opening))
      expect(parseTagOf(error)).toBe('AgentAccessOff')
      expect(yield* service.agentCommands.active).toEqual([])
      expect((yield* service.state).sessions).toHaveLength(1)
    }),
  )

  it.effect('refuses after a held open when the project choice is switched off and leaves no active command', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const { service, kernel } = yield* setup(host, {
        useDevices: true,
        agentAccess: true,
        projectAgentAccess: { [projectA]: true },
      })
      yield* service.setStartBehavior({ delayMs: 5000 })
      const opening = yield* Effect.forkChild(call(host, kernel, agentInThread('thread-1', projectA), deviceOpen, { deviceId: iosTablet }))
      yield* TestClock.adjust(Duration.millis(100))
      expect((yield* service.state).starting).toHaveLength(1)
      yield* service.saveSettings({ projectAgentAccess: { [projectA]: false } })
      yield* TestClock.adjust(Duration.millis(5000))
      const error = yield* Effect.flip(Fiber.join(opening))
      expect(parseTagOf(error)).toBe('AgentAccessOff')
      expect(yield* service.agentCommands.active).toEqual([])
      expect((yield* service.state).sessions).toHaveLength(1)
    }),
  )

  it.effect('opens another booted device while a cold boot is still held', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const { service, kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      yield* service.setStartBehavior({ delayMs: 5000 })
      const opening = yield* Effect.forkChild(call(host, kernel, agentInThread('thread-1', projectA), deviceOpen, { deviceId: iosTablet }))
      yield* TestClock.adjust(Duration.millis(100))
      expect((yield* service.state).starting).toHaveLength(1)
      const second = yield* Effect.forkChild(
        Effect.timeoutOption(call(host, kernel, agentInThread('thread-2', projectA), deviceOpen, { deviceId: iosPhone }), Duration.millis(100)),
      )
      yield* TestClock.adjust(Duration.millis(100))
      const secondResult = yield* Fiber.join(second)
      expect(Option.isSome(secondResult)).toBe(true)
      if (Option.isSome(secondResult)) {
        expect(secondResult.value.device.id).toBe('fake-ios-phone')
      }
      yield* TestClock.adjust(Duration.millis(5000))
      const first = yield* Fiber.join(opening)
      expect(first.device.id).toBe('fake-ios-tablet')
    }),
  )

  it.effect('keeps an agent inside its own thread', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const { service, kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      const threadOne = agentInThread('thread-1', projectA)
      const threadTwo = agentInThread('thread-2', projectA)
      yield* call(host, kernel, threadOne, deviceOpen, { deviceId: iosPhone })
      expect((yield* call(host, kernel, threadOne, deviceList, {})).open).toHaveLength(1)
      expect((yield* call(host, kernel, threadTwo, deviceList, {})).open).toHaveLength(0)
      const defaultMissing = yield* Effect.flip(call(host, kernel, threadTwo, deviceScreenshot, {}))
      expect(parseTagOf(defaultMissing)).toBe('DeviceNotOpen')
      const explicitMissing = yield* Effect.flip(call(host, kernel, threadTwo, deviceScreenshot, { deviceId: iosPhone }))
      expect(parseTagOf(explicitMissing)).toBe('DeviceNotOpen')
      expect(yield* call(host, kernel, threadTwo, deviceClose, { deviceId: iosPhone })).toEqual({ closedSessions: 0, poweredOff: false })
      const shutdownMissing = yield* Effect.flip(call(host, kernel, threadTwo, deviceClose, { deviceId: iosPhone, shutdown: true }))
      expect(parseTagOf(shutdownMissing)).toBe('DeviceOperationFailed')
      expect((yield* call(host, kernel, threadOne, deviceList, {})).open).toHaveLength(1)
      expect((yield* call(host, kernel, threadOne, deviceClose, { deviceId: iosPhone })).closedSessions).toBe(1)
      expect((yield* service.state).sessions).toEqual([])
    }),
  )

  it.effect('takes a screenshot, stores it through artifacts.put and answers its reference, absolute path and size', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const { kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      const invocation = agentInThread('thread-1', projectA)
      yield* call(host, kernel, invocation, deviceOpen, { deviceId: iosPhone })
      const answer = yield* call(host, kernel, invocation, deviceScreenshot, {})
      expect(answer).toEqual({
        uri: `artifact:sha256:${'a'.repeat(64)}`,
        path: '/tmp/fake-workspace/.notrecode/uploads/hash-device-screenshot.png',
        mediaType: 'image/png',
        width: 300,
        height: 650,
      })
      expect(host.puts).toHaveLength(1)
      expect(host.puts[0]?.mediaType).toBe('image/png')
      expect(host.puts[0]?.thread).toBe('thread-1')
      expect(host.puts[0]?.base64).toBe(Base64.encode(fakeScreenshotPngFixture))
      expect(host.calls.filter(entry => entry.operation === 'artifacts.put')).toHaveLength(1)
      expect(host.calls.filter(entry => entry.operation === 'artifacts.materialize')).toHaveLength(1)
      expect(host.calls.filter(entry => entry.operation === 'workspace.root')).toHaveLength(1)
    }),
  )

  it.effect('writes a temporary screenshot file when the thread has no folder', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const reason = 'Thread has no folder.'
      host.failures.set('artifacts.materialize', operationDenied('artifacts.materialize', reason))
      host.failures.set('workspace.root', operationDenied('workspace.root', reason))
      const { kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      const invocation = agentInThread('thread-1', undefined)
      yield* call(host, kernel, invocation, deviceOpen, { deviceId: iosPhone })
      const answer = yield* call(host, kernel, invocation, deviceScreenshot, {})
      const cleanup = Effect.sync(() => {
        rmSync(answer.path, { force: true })
      })
      yield* Effect.sync(() => {
        expect(answer.uri).toBe(`artifact:sha256:${'a'.repeat(64)}`)
        expect(answer.mediaType).toBe('image/png')
        expect(answer.width).toBe(300)
        expect(answer.height).toBe(650)
        expect(isAbsolute(answer.path)).toBe(true)
        expect(answer.path.endsWith('.png')).toBe(true)
        expect(new Uint8Array(readFileSync(answer.path))).toEqual(fakeScreenshotPngFixture)
        expect(host.puts).toHaveLength(1)
        expect(host.puts[0]?.base64).toBe(Base64.encode(fakeScreenshotPngFixture))
        expect(host.calls.filter(entry => entry.operation === 'artifacts.materialize')).toHaveLength(1)
      }).pipe(Effect.ensuring(cleanup))
    }),
  )

  it.effect('names the host reason when artifacts.put is refused', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const reason = 'Thread has no folder.'
      host.failures.set('artifacts.put', operationDenied('artifacts.put', reason))
      const { kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      const invocation = agentInThread('thread-1', undefined)
      yield* call(host, kernel, invocation, deviceOpen, { deviceId: iosPhone })
      const error = yield* Effect.flip(call(host, kernel, invocation, deviceScreenshot, {}))
      expect(parseTagOf(error)).toBe('DeviceOperationFailed')
      expect(error).toMatchObject({ message: expect.stringContaining(reason) })
      expect(host.calls.filter(entry => entry.operation === 'workspace.root')).toHaveLength(0)
    }),
  )

  it('describes the screenshot answer as a file the agent opens with its image tool or puts through artifacts', () => {
    const description = deviceScreenshot.description ?? ''
    expect(description.length).toBeGreaterThan(0)
    expect(description.length).toBeLessThanOrEqual(160)
    expect(description).toContain('file')
    expect(description).toContain('`path`')
    expect(description).toContain('image tool')
    expect(description).toContain('artifacts.get')
  })

  it.effect('chooses a device by platform and opens the booted one', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const { kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      const invocation = agentInThread('thread-1', projectA)
      const refused = yield* Effect.flip(call(host, kernel, invocation, deviceOpen, {}))
      expect(parseTagOf(refused)).toBe('DeviceChoiceNeeded')
      const opened = yield* call(host, kernel, invocation, deviceOpen, { platform: 'ios' })
      expect(opened.device.id).toBe('fake-ios-phone')
      expect(opened.device.booted).toBe(true)
      const android = yield* call(host, kernel, invocation, deviceOpen, { platform: 'android' })
      expect(android.device.id).toBe('FAKE-ANDROID-PHONE-01')
      expect(android.device.booted).toBe(true)
    }),
  )

  it.effect('settles claims between two agents: keeps a running holder, releases an idle one and warns about the rest', () =>
    Effect.gen(function* () {
      const host = makeHost()
      host.threads.set('thread-1', { id: 'thread-1', title: 'Build the app', project: projectA })
      host.threads.set('thread-2', { id: 'thread-2', title: 'Run tests', project: projectA })
      host.threads.set('thread-3', { id: 'thread-3', title: 'Check layout', project: projectA })
      host.threads.set('thread-4', { id: 'thread-4', title: 'Ship it', project: projectA })
      host.activeThreads.add('thread-1')
      const { service, kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      const one = agentInThread('thread-1', projectA)
      const two = agentInThread('thread-2', projectA)
      const three = agentInThread('thread-3', projectA)
      const four = agentInThread('thread-4', projectA)

      const first = yield* call(host, kernel, one, deviceOpen, { deviceId: iosPhone })
      const again = yield* call(host, kernel, one, deviceOpen, { deviceId: iosPhone })
      expect(again.command).toBe(first.command)
      expect(yield* service.agentCommands.created).toHaveLength(1)
      expect(yield* service.agentCommands.ended).toEqual([])

      const warned = yield* call(host, kernel, two, deviceOpen, { deviceId: iosPhone })
      expect(warned.guide).toContain('Thread Build the app (thread-1) also has this device open')
      expect(warned.guide.startsWith('Thread Build the app (thread-1)')).toBe(true)
      expect(yield* service.agentCommands.ended).toEqual([])

      host.activeThreads.delete('thread-1')
      host.activeThreads.add('thread-2')
      const released = yield* call(host, kernel, three, deviceOpen, { deviceId: iosPhone })
      expect(yield* service.agentCommands.ended).toEqual([{ command: first.command, threadId: 'thread-1', deviceId: iosPhone, reason: 'session' }])
      expect(released.guide).toContain('Thread Run tests (thread-2) also has this device open')
      expect(released.guide).not.toContain('thread-1')

      host.unreadableRuns.add('thread-2')
      const unreadable = yield* call(host, kernel, four, deviceOpen, { deviceId: iosPhone })
      expect(unreadable.guide).toContain('Run tests (thread-2)')
      expect((yield* service.agentCommands.ended).filter(end => end.threadId === 'thread-2')).toEqual([])
    }),
  )

  it.effect('releases the claim of a deleted thread when another agent opens the device', () =>
    Effect.gen(function* () {
      const host = makeHost()
      host.threads.set('thread-1', { id: 'thread-1', title: 'One', project: projectA })
      host.threads.set('thread-2', { id: 'thread-2', title: 'Two', project: projectA })
      host.threads.set('thread-3', { id: 'thread-3', title: 'Three', project: projectA })
      host.activeThreads.add('thread-1')
      host.activeThreads.add('thread-2')
      const { service, kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      yield* call(host, kernel, agentInThread('thread-1', projectA), deviceOpen, { deviceId: iosPhone })
      yield* call(host, kernel, agentInThread('thread-2', projectA), deviceOpen, { deviceId: iosPhone })
      host.threads.delete('thread-2')
      const opened = yield* call(host, kernel, agentInThread('thread-3', projectA), deviceOpen, { deviceId: iosPhone })
      expect(opened.guide).toContain('One (thread-1)')
      expect(opened.guide).not.toContain('thread-2')
      expect((yield* service.agentCommands.ended).filter(end => end.threadId === 'thread-2')).toHaveLength(1)
    }),
  )

  it.effect('honest close closes only the thread and releases its claim, then shutdown powers the device off', () =>
    Effect.gen(function* () {
      const host = makeHost()
      host.threads.set('thread-1', { id: 'thread-1', title: 'One', project: projectA })
      host.threads.set('thread-2', { id: 'thread-2', title: 'Two', project: projectA })
      const { service, kernel } = yield* setup(host, { useDevices: true, agentAccess: true })
      const one = agentInThread('thread-1', projectA)
      const two = agentInThread('thread-2', projectA)
      yield* call(host, kernel, one, deviceOpen, { deviceId: iosPhone })
      yield* call(host, kernel, two, deviceOpen, { deviceId: iosPhone })
      const closedOne = yield* call(host, kernel, one, deviceClose, { deviceId: iosPhone })
      expect(closedOne).toEqual({ closedSessions: 1, poweredOff: false })
      expect((yield* service.state).sessions.map(session => session.threadId)).toEqual(['thread-2'])
      expect((yield* service.agentCommands.ended).some(end => end.threadId === 'thread-1' && end.reason === 'session')).toBe(true)
      const closedTwo = yield* call(host, kernel, two, deviceClose, { deviceId: iosPhone, shutdown: true })
      expect(closedTwo).toEqual({ closedSessions: 1, poweredOff: true })
      expect((yield* service.state).sessions).toEqual([])
      expect((yield* service.state).devices.find(device => device.id === iosPhone)?.booted).toBe(false)
    }),
  )

  it.effect('hides and restores the agent tool entries as settings change', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const invocation = agentInThread('thread-1', projectA)
      const visibleFor = (settings: DeviceCockpitSettings) =>
        filterDeviceAgentExposuresForCaller(deviceAgentExposures, settings).pipe(withInvocation(invocation), Effect.provide(host.layer))
      const enabled = { ...defaultDeviceCockpitSettings, useDevices: true, agentAccess: true }
      expect((yield* visibleFor(enabled)).map(operationOf).toSorted()).toEqual(deviceAgentOperations.map(operation => operation.id).toSorted())
      expect(Array.from(yield* visibleFor({ ...enabled, useDevices: false }))).toEqual([])
      expect(Array.from(yield* visibleFor({ ...enabled, agentAccess: false }))).toEqual([])
      expect(Array.from(yield* visibleFor({ ...enabled, projectAgentAccess: { [projectA]: false } }))).toEqual([])
      expect((yield* visibleFor({ ...enabled, projectAgentAccess: { [projectB]: false } })).map(operationOf).toSorted()).toEqual(
        deviceAgentOperations.map(operation => operation.id).toSorted(),
      )
    }),
  )

  it.effect('keeps every agent tool entry for a caller without a thread, whatever the settings', () =>
    Effect.gen(function* () {
      const host = makeHost()
      const enabled = { ...defaultDeviceCockpitSettings, useDevices: true, agentAccess: true }
      const invocations = [
        { ...agentInvocation(), scope: {} },
        { ...agentInvocation(), scope: { thread: '' } },
      ]
      const settingsList = [defaultDeviceCockpitSettings, { ...enabled, useDevices: false }, { ...enabled, agentAccess: false }, enabled]
      for (const invocation of invocations) {
        const visibleFor = (settings: DeviceCockpitSettings) =>
          filterDeviceAgentExposuresForCaller(deviceAgentExposures, settings).pipe(withInvocation(invocation), Effect.provide(host.layer))
        for (const settings of settingsList) {
          expect((yield* visibleFor(settings)).map(operationOf).toSorted()).toEqual(deviceAgentOperations.map(operation => operation.id).toSorted())
        }
      }
    }),
  )
})
