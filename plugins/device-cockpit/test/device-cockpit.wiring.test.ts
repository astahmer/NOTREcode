import { describe, expect, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Duration, Effect, Fiber, FileSystem, Layer, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { deviceCockpitServiceStatus } from '../src/contracts/device-service-contract.ts'
import { deviceCockpitLiveInput } from '../src/contracts/operations/live-input.ts'
import { deviceCockpitLiveTicket } from '../src/contracts/operations/live-ticket.ts'
import { deviceCockpitLiveVideo } from '../src/contracts/operations/live-video.ts'
import { deviceCockpitClose, deviceCockpitOpen, deviceCockpitShutdown } from '../src/contracts/operations/sessions.ts'
import { deviceCockpitSettingsRead, deviceCockpitSettingsSave } from '../src/contracts/operations/settings.ts'
import { deviceCockpitStateRefresh } from '../src/contracts/operations/state.ts'
import { deviceCockpitToolsInstall, deviceCockpitToolsPlan } from '../src/contracts/operations/tools.ts'
import { decodeLiveFrameChunk } from '../src/domain/device-live.ts'
import { asDeviceId } from '../src/domain/device-values.ts'
import { buildDeviceCockpitPlugin } from '../src/plugin.ts'
import { DeviceService } from '../src/server/device-service.ts'
import type { DeviceServiceShape } from '../src/server/device-service.ts'
import { pageHandlerEntries } from '../src/server/handlers/index.ts'
import { makeFakeDeviceService } from './support/fake-device-service.ts'
import { FAKE_LIVE_FRAME_INTERVAL_MS } from './support/fake-live-fixture.ts'
import { nodeFileSystem } from './support/node-platform.ts'
import { invokeAs, kernelForEntries, streamAs } from './support/handler-kernel.ts'
import { personInvocation, serviceInvocation } from './support/test-invocations.ts'

describe('device cockpit wiring through the kernel with the fake service', () => {
  it.effect('walks setup, open, live picture, input, close and shutdown through page operations', () =>
    Effect.gen(function* () {
      const service = yield* makeFakeDeviceService()
      const kernel = kernelForEntries(pageHandlerEntries(service))
      expect(yield* invokeAs(kernel, personInvocation, deviceCockpitServiceStatus, {})).toEqual({ state: 'off' })
      const defaults = yield* invokeAs(kernel, personInvocation, deviceCockpitSettingsRead, {})
      expect(defaults).toMatchObject({ useDevices: false, agentAccess: false, onboardingCompleted: false })

      const plan = yield* invokeAs(kernel, personInvocation, deviceCockpitToolsPlan, {})
      expect(plan.tools.map(tool => [tool.name, tool.version])).toEqual([
        ['hub', '0.26.1'],
        ['agent', '0.22.0'],
        ['androidPhoneHelper', '4.0'],
      ])
      yield* invokeAs(kernel, personInvocation, deviceCockpitToolsInstall, { tool: 'hub', confirm: true })
      const saved = yield* invokeAs(kernel, personInvocation, deviceCockpitSettingsSave, { useDevices: true })
      expect(saved).toMatchObject({ useDevices: true, onboardingCompleted: true })

      const listed = yield* invokeAs(kernel, personInvocation, deviceCockpitStateRefresh, {})
      expect(listed.service).toEqual({ state: 'ready', detail: null })
      expect(listed.devices.map(device => device.name)).toContain('Demo iPhone 1')
      const demo = asDeviceId('fake-ios-phone')
      const session = yield* invokeAs(kernel, personInvocation, deviceCockpitOpen, { threadId: 'thread-1', deviceId: demo, platform: 'ios' })
      expect(session).toMatchObject({ threadId: 'thread-1', deviceId: demo, platform: 'ios', openedBy: 'person' })

      const ticket = yield* invokeAs(kernel, personInvocation, deviceCockpitLiveTicket, { threadId: 'thread-1', deviceId: demo, media: 'h264' })
      expect(ticket.viewerId.length).toBeGreaterThan(0)
      expect(
        yield* invokeAs(kernel, personInvocation, deviceCockpitLiveInput, {
          viewerId: ticket.viewerId,
          batchSeq: 0,
          events: [{ _tag: 'pointer', action: 'begin', x: 0.5, y: 0.5 }],
        }),
      ).toEqual({ batchSeq: 0 })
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

      expect(yield* invokeAs(kernel, personInvocation, deviceCockpitClose, { threadId: 'thread-1', deviceId: demo })).toEqual({
        closedSessions: 1,
        poweredOff: false,
      })
      expect(yield* invokeAs(kernel, personInvocation, deviceCockpitShutdown, { deviceId: demo, platform: 'ios' })).toEqual({ poweredOff: true })
      const stopped = yield* invokeAs(kernel, personInvocation, deviceCockpitStateRefresh, {})
      expect(stopped.devices.find(device => device.id === demo)?.booted).toBe(false)
    }),
  )

  it.live('stops the device service and ends agent commands when the plugin generation retires while a call still holds it', () =>
    Effect.gen(function* () {
      const events = yield* Ref.make<ReadonlyArray<string>>([])
      const base = yield* makeFakeDeviceService()
      const service: DeviceServiceShape = {
        ...base,
        stop: Ref.update(events, previous => [...previous, 'stop']),
        agentCommands: {
          ...base.agentCommands,
          endAll: Effect.gen(function* () {
            yield* Ref.update(events, previous => [...previous, 'endAll'])

            return []
          }),
        },
      }
      const plugin = buildDeviceCockpitPlugin({ deviceServiceLayer: Layer.succeed(DeviceService, service) })
      const hold = defineOperation({ id: 'test.hold', kind: 'query', input: Schema.Struct({}), output: Schema.String })
      const gate = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      const holder = definePlugin({
        id: 'test-holder',
        version: '1.0.0',
        operations: [hold],
        setup: Effect.succeed([
          contribute(hold).impl({
            name: 'hold',
            run: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate)), Effect.as('held')),
          }),
        ]),
      })
      const kernel = yield* makeKernel([holder, plugin]).pipe(Effect.provideService(FileSystem.FileSystem, nodeFileSystem))
      expect((yield* kernel.generation).diagnostics).toEqual([])
      const call = yield* Effect.forkChild(kernel.invoke(hold, {}))
      yield* Deferred.await(started)
      expect(call.pollUnsafe()).toBeUndefined()
      expect(yield* Ref.get(events)).toEqual([])
      yield* kernel.reload([holder], { strict: true })
      expect(call.pollUnsafe()).toBeUndefined()
      const shutdown = yield* Effect.timeoutOption(
        Effect.gen(function* () {
          while (true) {
            const seen = yield* Ref.get(events)
            if (seen.includes('stop') && seen.includes('endAll')) {
              return true
            }
            yield* Effect.yieldNow
          }
        }),
        Duration.seconds(1),
      )
      const whileHeld = yield* Ref.get(events)
      yield* Deferred.succeed(gate, undefined)
      expect(yield* Fiber.join(call)).toBe('held')
      expect(shutdown._tag).toBe('Some')
      expect(whileHeld).toEqual(['stop', 'endAll'])
    }),
  )
})
