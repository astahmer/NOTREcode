import { describe, expect, it } from '@effect/vitest'
import type { Invocation } from '@notrecode/kernel/invocation'
import type { OperationDef } from '@notrecode/kernel/operation'
import { Duration, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { deviceCockpitOperations } from '../../src/contracts/device-cockpit-operations.ts'
import { deviceCockpitServiceStatus } from '../../src/contracts/device-service-contract.ts'
import { deviceCockpitAccessibilityRead } from '../../src/contracts/operations/accessibility.ts'
import { deviceCockpitActionRun } from '../../src/contracts/operations/action.ts'
import { deviceCockpitDetailRead } from '../../src/contracts/operations/detail.ts'
import { deviceCockpitEventLogWatch } from '../../src/contracts/operations/event-log.ts'
import { deviceCockpitForegroundWatch } from '../../src/contracts/operations/foreground.ts'
import { deviceCockpitLiveInput } from '../../src/contracts/operations/live-input.ts'
import { deviceCockpitLiveTicket } from '../../src/contracts/operations/live-ticket.ts'
import { deviceCockpitLiveVideo } from '../../src/contracts/operations/live-video.ts'
import { deviceCockpitScreenshot } from '../../src/contracts/operations/screenshot.ts'
import { deviceCockpitClose, deviceCockpitOpen, deviceCockpitShutdown } from '../../src/contracts/operations/sessions.ts'
import { deviceCockpitSettingsRead, deviceCockpitSettingsSave } from '../../src/contracts/operations/settings.ts'
import { deviceCockpitStateRefresh, deviceCockpitStateWatch } from '../../src/contracts/operations/state.ts'
import { deviceCockpitToolsCancel, deviceCockpitToolsInstall, deviceCockpitToolsPlan } from '../../src/contracts/operations/tools.ts'
import { LIVE_TICKET_TTL_MS, decodeLiveFrameChunk } from '../../src/domain/device-live.ts'
import { asDeviceId } from '../../src/domain/device-values.ts'
import { makeFakeDeviceService } from '../support/fake-device-service.ts'
import type { FakeDeviceServiceShape } from '../support/fake-device-service.ts'
import { FAKE_LIVE_FRAME_INTERVAL_MS } from '../support/fake-live-fixture.ts'
import type { FakeKernelClient } from '../support/views/testing/fake-kernel-client.ts'
import { invokeAs, kernelForEntries, streamAs } from '../support/handler-kernel.ts'
import { agentInvocation, personInvocation, serviceInvocation } from '../support/test-invocations.ts'
import { pageHandlerEntries } from '../../src/server/handlers/index.ts'

const parseTagOf = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && '_tag' in value && typeof value._tag === 'string' ? value._tag : undefined

const parseReasonOf = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && 'reason' in value && typeof value.reason === 'string' ? value.reason : undefined

const parseCodeOf = (value: unknown): string | undefined =>
  typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string' ? value.code : undefined

const withKernel = <A, E, R>(run: (input: { readonly service: FakeDeviceServiceShape; readonly kernel: FakeKernelClient }) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const service = yield* makeFakeDeviceService()
    const kernel = kernelForEntries(pageHandlerEntries(service))
    return yield* run({ service, kernel })
  })

type Call = (kernel: FakeKernelClient, invocation: Invocation) => Effect.Effect<unknown, unknown>

const callUnary =
  <I, O, E>(operation: OperationDef<I, O, E, 'query' | 'mutation'>, input: NoInfer<I>): Call =>
  (kernel, invocation) =>
    invokeAs(kernel, invocation, operation, input)

const callStream =
  <I, O, E>(operation: OperationDef<I, O, E, 'stream' | 'subscription'>, input: NoInfer<I>): Call =>
  (kernel, invocation) =>
    Stream.runCollect(Stream.take(streamAs(kernel, invocation, operation, input), 1))

const thread = 'thread-1'
const iosPhone = asDeviceId('fake-ios-phone')
const iosTablet = asDeviceId('fake-ios-tablet')
const androidPhone = asDeviceId('FAKE-ANDROID-PHONE-01')
const openIosInput = { threadId: thread, deviceId: iosPhone, platform: 'ios' as const }
const targetIos = { threadId: thread, deviceId: iosPhone }
const liveTicketInput = { threadId: thread, deviceId: iosPhone, media: 'h264' as const }

const personOnlyCalls = {
  [deviceCockpitServiceStatus.id]: callUnary(deviceCockpitServiceStatus, {}),
  [deviceCockpitStateWatch.id]: callStream(deviceCockpitStateWatch, {}),
  [deviceCockpitStateRefresh.id]: callUnary(deviceCockpitStateRefresh, {}),
  [deviceCockpitOpen.id]: callUnary(deviceCockpitOpen, openIosInput),
  [deviceCockpitClose.id]: callUnary(deviceCockpitClose, { threadId: thread }),
  [deviceCockpitShutdown.id]: callUnary(deviceCockpitShutdown, { deviceId: iosPhone, platform: 'ios' }),
  [deviceCockpitDetailRead.id]: callUnary(deviceCockpitDetailRead, targetIos),
  [deviceCockpitActionRun.id]: callUnary(deviceCockpitActionRun, {
    ...targetIos,
    action: { _tag: 'setAppearance', value: 'light' },
  }),
  [deviceCockpitScreenshot.id]: callUnary(deviceCockpitScreenshot, targetIos),
  [deviceCockpitAccessibilityRead.id]: callUnary(deviceCockpitAccessibilityRead, targetIos),
  [deviceCockpitEventLogWatch.id]: callStream(deviceCockpitEventLogWatch, targetIos),
  [deviceCockpitForegroundWatch.id]: callStream(deviceCockpitForegroundWatch, targetIos),
  [deviceCockpitSettingsRead.id]: callUnary(deviceCockpitSettingsRead, {}),
  [deviceCockpitSettingsSave.id]: callUnary(deviceCockpitSettingsSave, { useDevices: true }),
  [deviceCockpitLiveTicket.id]: callUnary(deviceCockpitLiveTicket, liveTicketInput),
  [deviceCockpitLiveVideo.id]: callStream(deviceCockpitLiveVideo, { ticket: 'ticket-1' }),
  [deviceCockpitLiveInput.id]: callUnary(deviceCockpitLiveInput, { viewerId: 'viewer-1', batchSeq: 0, events: [] }),
  [deviceCockpitToolsPlan.id]: callUnary(deviceCockpitToolsPlan, {}),
  [deviceCockpitToolsInstall.id]: callUnary(deviceCockpitToolsInstall, { tool: 'hub', confirm: true }),
  [deviceCockpitToolsCancel.id]: callUnary(deviceCockpitToolsCancel, { tool: 'hub' }),
}

const enable = (service: FakeDeviceServiceShape) => service.saveSettings({ useDevices: true, agentAccess: true })

describe('page operation handlers', () => {
  it.effect('gives every page operation a handler, and refuses every one to an agent with a typed error', () =>
    withKernel(({ kernel }) =>
      Effect.gen(function* () {
        const entries = pageHandlerEntries(yield* makeFakeDeviceService())
        expect(entries.map(entry => entry.operation.id).toSorted()).toEqual(deviceCockpitOperations.map(operation => operation.id).toSorted())
        expect(Object.keys(personOnlyCalls).toSorted()).toEqual(deviceCockpitOperations.map(operation => operation.id).toSorted())
        for (const operation of deviceCockpitOperations) {
          const call = personOnlyCalls[operation.id]
          expect(call).toBeDefined()
          if (call === undefined) {
            continue
          }
          const error = yield* Effect.flip(call(kernel, agentInvocation()))
          expect(parseTagOf(error)).toBe('DeviceCockpitPersonOnly')
        }
      }),
    ),
  )

  it.effect('answers the legacy status, the state stream and a refresh after enabling', () =>
    withKernel(({ kernel }) =>
      Effect.gen(function* () {
        expect(yield* invokeAs(kernel, personInvocation, deviceCockpitServiceStatus, {})).toEqual({ state: 'off' })
        const first = Array.from(yield* Stream.runCollect(Stream.take(streamAs(kernel, personInvocation, deviceCockpitStateWatch, {}), 1)))[0]
        expect(first).toMatchObject({ revision: 0, service: { state: 'disabled', detail: null }, devices: [] })
        const saved = yield* invokeAs(kernel, personInvocation, deviceCockpitSettingsSave, { useDevices: true, agentAccess: true })
        expect(saved.onboardingCompleted).toBe(true)
        const refreshed = yield* invokeAs(kernel, personInvocation, deviceCockpitStateRefresh, {})
        expect(refreshed.service).toEqual({ state: 'ready', detail: null })
        expect(refreshed.devices).toHaveLength(5)
      }),
    ),
  )

  it.effect('answers open, close and shutdown through the kernel, with typed refusals', () =>
    withKernel(({ service, kernel }) =>
      Effect.gen(function* () {
        const off = yield* Effect.flip(invokeAs(kernel, personInvocation, deviceCockpitOpen, openIosInput))
        expect(parseTagOf(off)).toBe('DevicesOff')
        yield* enable(service)
        const session = yield* invokeAs(kernel, personInvocation, deviceCockpitOpen, openIosInput)
        expect(session).toMatchObject({ threadId: thread, deviceId: iosPhone, platform: 'ios', openedBy: 'person' })
        const closed = yield* invokeAs(kernel, personInvocation, deviceCockpitClose, { threadId: thread, deviceId: iosPhone })
        expect(closed).toEqual({ closedSessions: 1, poweredOff: false })
        const missing = yield* Effect.flip(invokeAs(kernel, personInvocation, deviceCockpitClose, { threadId: thread, shutdown: true }))
        expect(parseTagOf(missing)).toBe('DeviceOperationFailed')
        yield* invokeAs(kernel, personInvocation, deviceCockpitOpen, openIosInput)
        const shut = yield* invokeAs(kernel, personInvocation, deviceCockpitShutdown, { deviceId: iosPhone, platform: 'ios' })
        expect(shut).toEqual({ poweredOff: true })
        const unknown = yield* Effect.flip(
          invokeAs(kernel, personInvocation, deviceCockpitOpen, { threadId: thread, deviceId: asDeviceId('missing-device'), platform: 'ios' }),
        )
        expect(parseTagOf(unknown)).toBe('DeviceNotFound')
      }),
    ),
  )

  it.effect('answers detail and action and their typed refusals', () =>
    withKernel(({ service, kernel }) =>
      Effect.gen(function* () {
        yield* enable(service)
        const notOpen = yield* Effect.flip(invokeAs(kernel, personInvocation, deviceCockpitDetailRead, targetIos))
        expect(parseTagOf(notOpen)).toBe('DeviceNotOpen')
        yield* invokeAs(kernel, personInvocation, deviceCockpitOpen, openIosInput)
        const before = yield* invokeAs(kernel, personInvocation, deviceCockpitDetailRead, targetIos)
        expect(before.appearance).toBe('light')
        const after = yield* invokeAs(kernel, personInvocation, deviceCockpitActionRun, {
          ...targetIos,
          action: { _tag: 'setAppearance', value: 'dark' },
        })
        expect(after.appearance).toBe('dark')
        yield* invokeAs(kernel, personInvocation, deviceCockpitOpen, { threadId: thread, deviceId: androidPhone, platform: 'android' })
        const unsupported = yield* Effect.flip(
          invokeAs(kernel, personInvocation, deviceCockpitActionRun, {
            threadId: thread,
            deviceId: androidPhone,
            action: { _tag: 'sendPush', appId: 'com.fake.app', payload: 'hi' },
          }),
        )
        expect(parseTagOf(unsupported)).toBe('DeviceActionUnavailable')
      }),
    ),
  )

  it.effect('answers screenshot, accessibility, event log and foreground streams', () =>
    withKernel(({ service, kernel }) =>
      Effect.gen(function* () {
        yield* enable(service)
        yield* invokeAs(kernel, personInvocation, deviceCockpitOpen, openIosInput)
        const png = yield* invokeAs(kernel, personInvocation, deviceCockpitScreenshot, targetIos)
        expect(Array.from(png.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47])
        const snapshot = yield* invokeAs(kernel, personInvocation, deviceCockpitAccessibilityRead, targetIos)
        expect(snapshot.screen).toEqual({ width: 300, height: 650 })
        expect(snapshot.elements.length).toBeGreaterThan(0)
        const log = Array.from(yield* Stream.runCollect(Stream.take(streamAs(kernel, personInvocation, deviceCockpitEventLogWatch, targetIos), 1)))[0]
        expect(log?.entries.length).toBeGreaterThan(0)
        const foreground = Array.from(yield* Stream.runCollect(Stream.take(streamAs(kernel, personInvocation, deviceCockpitForegroundWatch, targetIos), 1)))[0]
        expect(foreground).toEqual({ appId: null })
        const notOpen = yield* Effect.flip(invokeAs(kernel, personInvocation, deviceCockpitScreenshot, { threadId: thread, deviceId: iosTablet }))
        expect(parseTagOf(notOpen)).toBe('DeviceNotOpen')
      }),
    ),
  )

  it.effect('reserves device, agent and project consent for a person', () =>
    withKernel(({ kernel }) =>
      Effect.gen(function* () {
        const before = yield* invokeAs(kernel, personInvocation, deviceCockpitSettingsRead, {})
        for (const patch of [{ useDevices: true }, { agentAccess: true }, { projectAgentAccess: { '/work/a': true } }]) {
          const error = yield* Effect.flip(invokeAs(kernel, agentInvocation(), deviceCockpitSettingsSave, patch))
          expect(parseTagOf(error)).toBe('DeviceCockpitPersonOnly')
        }
        expect(yield* invokeAs(kernel, personInvocation, deviceCockpitSettingsRead, {})).toEqual(before)
      }),
    ),
  )

  it.effect('reads and saves settings through the kernel', () =>
    withKernel(({ kernel }) =>
      Effect.gen(function* () {
        const defaults = yield* invokeAs(kernel, personInvocation, deviceCockpitSettingsRead, {})
        expect(defaults).toEqual({
          useDevices: false,
          agentAccess: false,
          projectAgentAccess: {},
          autoShowFloating: true,
          onboardingCompleted: false,
        })
        const enabled = yield* invokeAs(kernel, personInvocation, deviceCockpitSettingsSave, {
          useDevices: true,
          agentAccess: true,
          projectAgentAccess: { '/work/a': false },
        })
        expect(enabled).toEqual({
          useDevices: true,
          agentAccess: true,
          projectAgentAccess: { '/work/a': false },
          autoShowFloating: true,
          onboardingCompleted: true,
        })
        const disabled = yield* invokeAs(kernel, personInvocation, deviceCockpitSettingsSave, { useDevices: false, agentAccess: true })
        expect(disabled.agentAccess).toBe(false)
        expect(disabled.useDevices).toBe(false)
      }),
    ),
  )

  it.effect('gives live tickets, serves framed video to a service link, refuses expired tickets and guards input batches', () =>
    withKernel(({ service, kernel }) =>
      Effect.gen(function* () {
        yield* enable(service)
        yield* invokeAs(kernel, personInvocation, deviceCockpitOpen, openIosInput)
        const ticket = yield* invokeAs(kernel, personInvocation, deviceCockpitLiveTicket, liveTicketInput)
        expect(ticket.viewerId.length).toBeGreaterThan(0)
        expect(ticket.media).toBe('h264')
        const input = yield* invokeAs(kernel, personInvocation, deviceCockpitLiveInput, {
          viewerId: ticket.viewerId,
          batchSeq: 0,
          events: [{ _tag: 'pointer', action: 'begin', x: 0.2, y: 0.2 }],
        })
        expect(input).toEqual({ batchSeq: 0 })
        const stale = yield* Effect.flip(invokeAs(kernel, personInvocation, deviceCockpitLiveInput, { viewerId: ticket.viewerId, batchSeq: 0, events: [] }))
        expect(parseTagOf(stale)).toBe('LiveInputRefused')
        const noViewer = yield* Effect.flip(invokeAs(kernel, personInvocation, deviceCockpitLiveInput, { viewerId: 'missing-viewer', batchSeq: 0, events: [] }))
        expect(parseTagOf(noViewer)).toBe('LiveInputRefused')
        const fiber = yield* Effect.forkChild(
          Stream.runCollect(Stream.take(streamAs(kernel, serviceInvocation, deviceCockpitLiveVideo, { ticket: ticket.ticket }), 4)),
        )
        for (let index = 0; index < 4; index += 1) {
          yield* TestClock.adjust(Duration.millis(FAKE_LIVE_FRAME_INTERVAL_MS + 1))
        }
        const chunks = Array.from(yield* Fiber.join(fiber))
        let rest: Uint8Array = new Uint8Array(0)
        const frames = []
        for (const chunk of chunks) {
          const step = decodeLiveFrameChunk(rest, chunk)
          expect(step.error).toBeNull()
          frames.push(...step.frames)
          rest = step.rest
        }
        expect(frames.map(frame => frame._tag)).toEqual(['screen', 'decoder', 'key', 'delta'])
        const unknown = yield* Effect.flip(Stream.runCollect(Stream.take(streamAs(kernel, serviceInvocation, deviceCockpitLiveVideo, { ticket: 'nope' }), 1)))
        expect(parseTagOf(unknown)).toBe('LiveTicketRefused')
        const expiredTicket = yield* invokeAs(kernel, personInvocation, deviceCockpitLiveTicket, liveTicketInput)
        yield* TestClock.adjust(Duration.millis(LIVE_TICKET_TTL_MS + 1))
        const expired = yield* Effect.flip(
          Stream.runCollect(Stream.take(streamAs(kernel, serviceInvocation, deviceCockpitLiveVideo, { ticket: expiredTicket.ticket }), 1)),
        )
        expect(parseTagOf(expired)).toBe('LiveTicketRefused')
        expect(parseReasonOf(expired)).toBe('expired')
      }),
    ),
  )

  it.effect('offers the tool plan, installs with confirm true, answers already installed and reports typed failures', () =>
    withKernel(({ service, kernel }) =>
      Effect.gen(function* () {
        const plan = yield* invokeAs(kernel, personInvocation, deviceCockpitToolsPlan, {})
        expect(plan.tools.map(tool => tool.name)).toEqual(['hub', 'agent', 'androidPhoneHelper'])
        expect(plan.tools.every(tool => !tool.installed)).toBe(true)
        const installed = yield* invokeAs(kernel, personInvocation, deviceCockpitToolsInstall, { tool: 'hub', confirm: true })
        expect(installed).toEqual({ tool: 'hub', alreadyInstalled: false })
        const again = yield* invokeAs(kernel, personInvocation, deviceCockpitToolsInstall, { tool: 'hub', confirm: true })
        expect(again).toEqual({ tool: 'hub', alreadyInstalled: true })
        yield* service.tools.setInstallBehavior({ failure: 'wrong-checksum' })
        const failed = yield* Effect.flip(invokeAs(kernel, personInvocation, deviceCockpitToolsInstall, { tool: 'agent', confirm: true }))
        expect(parseTagOf(failed)).toBe('DeviceToolInstallFailed')
        expect(parseCodeOf(failed)).toBe('wrong-checksum')
        expect(yield* invokeAs(kernel, personInvocation, deviceCockpitToolsCancel, { tool: 'hub' })).toEqual({ cancelled: false })
      }),
    ),
  )
})
