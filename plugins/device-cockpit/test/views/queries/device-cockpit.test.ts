import { describe, expect, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { asDeviceId } from '../../../src/domain/device-values.ts'
import { pageHandlerEntries } from '../../../src/server/handlers/index.ts'
import { makeFakeDeviceService } from '../../support/fake-device-service.ts'
import { kernelForEntries } from '../../support/handler-kernel.ts'
import { deviceStateChanges, openDevice, readDeviceSettings, refreshDeviceState, shutdownDevice } from '../../../src/ui/queries/device-cockpit.ts'

const iosPhone = asDeviceId('fake-ios-phone')
const iosTablet = asDeviceId('fake-ios-tablet')

describe('device cockpit view queries', () => {
  it.effect('watches the fake state, refreshes it, opens and shuts a device down through the kernel', () =>
    Effect.gen(function* () {
      const service = yield* makeFakeDeviceService()
      const kernel = kernelForEntries(pageHandlerEntries(service))
      yield* service.saveSettings({ useDevices: true })
      const first = yield* Stream.runCollect(Stream.take(deviceStateChanges, 1)).pipe(Effect.provide(kernel.layer))
      expect(Array.from(first)[0]?.service.state).toBe('idle')

      const ready = yield* refreshDeviceState().pipe(Effect.provide(kernel.layer))
      expect(ready.service.state).toBe('ready')
      expect(ready.devices).toHaveLength(5)

      const session = yield* openDevice({ threadId: 'thread-1', platform: 'ios', deviceId: iosTablet }).pipe(Effect.provide(kernel.layer))
      expect(session).toMatchObject({ threadId: 'thread-1', deviceId: iosTablet, platform: 'ios', openedBy: 'person' })

      const stopped = yield* shutdownDevice({ platform: 'ios', deviceId: iosPhone }).pipe(Effect.provide(kernel.layer))
      expect(stopped).toEqual({ poweredOff: true })
      const state = yield* refreshDeviceState().pipe(Effect.provide(kernel.layer))
      expect(state.devices.find(device => device.id === iosPhone)?.booted).toBe(false)
    }),
  )

  it.effect('reads the settings and turns a refused operation into a readable failure', () =>
    Effect.gen(function* () {
      const service = yield* makeFakeDeviceService()
      const kernel = kernelForEntries(pageHandlerEntries(service))
      const error = yield* Effect.flip(refreshDeviceState().pipe(Effect.provide(kernel.layer)))
      expect(error.message).toBe('Devices are off. Turn on Use devices in Device settings before using the device tools.')
      expect(yield* service.saveSettings({ useDevices: true, onboardingCompleted: false })).toMatchObject({ useDevices: true })
      const settings = yield* readDeviceSettings().pipe(Effect.provide(kernel.layer))
      expect(settings.useDevices).toBe(true)
    }),
  )
})
