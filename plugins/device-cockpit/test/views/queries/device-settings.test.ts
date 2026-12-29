import { describe, expect, it } from '@effect/vitest'
import type { ClientError } from '@notrecode/transport/client'
import { Effect, Stream } from 'effect'
import { deviceCockpitSettingsRead, deviceCockpitSettingsSave } from '../../../src/contracts/operations/settings.ts'
import { deviceCockpitToolsPlan } from '../../../src/contracts/operations/tools.ts'
import type { FakeDeviceServiceShape } from '../../support/fake-device-service.ts'
import { makeFakeDeviceService } from '../../support/fake-device-service.ts'
import type { FakeKernelClient, FakeOperationHandler } from '../../support/views/testing/fake-kernel-client.ts'
import { answerOperation, makeFakeKernelClient } from '../../support/views/testing/fake-kernel-client.ts'
import {
  DeviceSettingsUnreadable,
  readDeviceProjects,
  readDeviceSettings,
  readDeviceToolsPlan,
  saveDeviceSettings,
} from '../../../src/ui/queries/device-settings.ts'

const projectsHandler: FakeOperationHandler = {
  operation: 'projects.list',
  invoke: () =>
    Effect.succeed({
      projects: [
        { path: '/work/a', name: 'Work A' },
        { path: '/work/b', name: 'Work B' },
      ],
    }),
  // SAFETY: this handler's stream path is never followed in this test, so only the refusal's tag and message are needed.
  stream: () => Stream.fail({ _tag: 'OperationDenied', message: 'not used' } as unknown as ClientError),
}

const makeKernel = () =>
  Effect.gen(function* () {
    const service = yield* makeFakeDeviceService()

    const kernel = makeFakeKernelClient([
      answerOperation(deviceCockpitSettingsRead, () => service.readSettings),
      answerOperation(deviceCockpitSettingsSave, patch => service.saveSettings(patch)),
      answerOperation(deviceCockpitToolsPlan, () => service.tools.plan),
      projectsHandler,
    ])
    return { service, kernel }
  })

const withKernel = <A, E, R>(run: (input: { readonly service: FakeDeviceServiceShape; readonly kernel: FakeKernelClient }) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const { service, kernel } = yield* makeKernel()
    return yield* run({ service, kernel }).pipe(Effect.provide(kernel.layer))
  })

describe('device settings queries', () => {
  it.effect('reads defaults, tool versions and projects from the fake service', () =>
    withKernel(({ kernel }) =>
      Effect.gen(function* () {
        const settings = yield* readDeviceSettings().pipe(Effect.provide(kernel.layer))
        expect(settings).toEqual({
          useDevices: false,
          agentAccess: false,
          projectAgentAccess: {},
          autoShowFloating: true,
          onboardingCompleted: false,
        })
        const plan = yield* readDeviceToolsPlan().pipe(Effect.provide(kernel.layer))
        expect(plan.tools.map(tool => [tool.name, tool.version])).toEqual([
          ['hub', '0.26.1'],
          ['agent', '0.22.0'],
          ['androidPhoneHelper', '4.0'],
        ])
        const projects = yield* readDeviceProjects().pipe(Effect.provide(kernel.layer))
        expect(projects.map(project => project.path)).toEqual(['/work/a', '/work/b'])
      }),
    ),
  )

  it.effect('saves a patch and reads the settings again from the server', () =>
    withKernel(({ kernel }) =>
      Effect.gen(function* () {
        const enabled = yield* saveDeviceSettings({ useDevices: true, agentAccess: true }).pipe(Effect.provide(kernel.layer))
        expect(enabled).toMatchObject({ useDevices: true, agentAccess: true, onboardingCompleted: true })
        const disabled = yield* saveDeviceSettings({ useDevices: false, agentAccess: true }).pipe(Effect.provide(kernel.layer))
        expect(disabled).toMatchObject({ useDevices: false, agentAccess: false })
        const calls = kernel.calls()
        expect(calls.slice(-2).map(call => call.operation)).toEqual(['deviceCockpit.settings.save', 'deviceCockpit.settings.read'])
      }),
    ),
  )

  it.effect('fails in the page’s words when the settings cannot be read', () =>
    Effect.gen(function* () {
      const kernel = makeFakeKernelClient([])
      const error = yield* Effect.flip(readDeviceSettings().pipe(Effect.provide(kernel.layer)))
      expect(error).toBeInstanceOf(DeviceSettingsUnreadable)
      expect(error.message).toMatch(/^Fake kernel client answers no deviceCockpit\.settings\.read/u)
    }),
  )
})
