import { describe, expect, it } from '@effect/vitest'
import { Context, Effect, Layer } from 'effect'
import { DeviceService, layerDeviceService } from '../../src/server/device-service.ts'

describe('DeviceService', () => {
  it.effect('answers the service is off', () =>
    Effect.gen(function* () {
      const services = yield* Effect.scoped(Layer.build(layerDeviceService))
      const deviceService = Context.get(services, DeviceService)

      expect(yield* deviceService.status).toEqual({ state: 'off' })
    }),
  )

  it.effect('answers tool destinations that say they are not known rather than pretending to be installed paths', () =>
    Effect.gen(function* () {
      const services = yield* Effect.scoped(Layer.build(layerDeviceService))
      const deviceService = Context.get(services, DeviceService)

      const plan = yield* deviceService.tools.plan
      expect(plan.tools).toHaveLength(3)
      for (const tool of plan.tools) {
        expect(tool.installed).toBe(false)
        expect(tool.destination).not.toContain('not installed')
        expect(tool.destination).toMatch(/not known|unknown/i)
      }
    }),
  )
})
