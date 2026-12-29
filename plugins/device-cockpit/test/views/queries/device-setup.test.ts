import { describe, expect, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { pageHandlerEntries } from '../../../src/server/handlers/index.ts'
import { makeFakeDeviceService } from '../../support/fake-device-service.ts'
import { kernelForEntries } from '../../support/handler-kernel.ts'
import {
  cancelDeviceTool,
  DeviceToolSetupFailed,
  deviceSetupStateChanges,
  installDeviceTool,
  readDeviceSetupSettings,
  readDeviceToolPlan,
  refreshDeviceSetupState,
  saveDeviceSetupSettings,
} from '../../../src/ui/queries/device-setup.ts'

const setupKernel = () =>
  Effect.gen(function* () {
    const service = yield* makeFakeDeviceService()

    const kernel = kernelForEntries(pageHandlerEntries(service))
    return { service, kernel }
  })

describe('device setup queries', () => {
  it.effect('reads and saves settings and reads the three-tool plan through the kernel', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setupKernel()
      const defaults = yield* readDeviceSetupSettings().pipe(Effect.provide(kernel.layer))
      expect(defaults).toMatchObject({ useDevices: false, agentAccess: false, onboardingCompleted: false })

      const saved = yield* saveDeviceSetupSettings({ useDevices: true }).pipe(Effect.provide(kernel.layer))
      expect(saved).toMatchObject({ useDevices: true, onboardingCompleted: true })

      const plan = yield* readDeviceToolPlan().pipe(Effect.provide(kernel.layer))
      expect(plan.tools.map(tool => tool.name)).toEqual(['hub', 'agent', 'androidPhoneHelper'])
      expect(plan.tools.every(tool => !tool.installed)).toBe(true)
    }),
  )

  it.effect('installs with confirm true, maps a typed tool failure with its hint, and cancels a tool', () =>
    Effect.gen(function* () {
      const { service, kernel } = yield* setupKernel()
      const installed = yield* installDeviceTool('hub').pipe(Effect.provide(kernel.layer))
      expect(installed).toEqual({ tool: 'hub', alreadyInstalled: false })
      expect(yield* cancelDeviceTool('hub').pipe(Effect.provide(kernel.layer))).toEqual({ cancelled: false })

      yield* service.tools.setInstallBehavior({ failure: 'wrong-checksum' })
      const failed = yield* Effect.flip(installDeviceTool('agent').pipe(Effect.provide(kernel.layer)))
      expect(failed).toBeInstanceOf(DeviceToolSetupFailed)
      expect(failed).toMatchObject({ tool: 'agent', code: 'wrong-checksum' })
      expect(failed.hint).toContain('try again')
    }),
  )

  it.effect('refreshes the state after enabling devices and follows the state stream', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setupKernel()
      yield* saveDeviceSetupSettings({ useDevices: true }).pipe(Effect.provide(kernel.layer))
      const refreshed = yield* refreshDeviceSetupState().pipe(Effect.provide(kernel.layer))
      expect(refreshed.service).toEqual({ state: 'ready', detail: null })
      expect(refreshed.devices.length).toBeGreaterThan(0)

      const first = Array.from(yield* Stream.runCollect(Stream.take(deviceSetupStateChanges, 1)).pipe(Effect.provide(kernel.layer)))[0]
      expect(first?.revision).toBeGreaterThanOrEqual(0)
    }),
  )
})
