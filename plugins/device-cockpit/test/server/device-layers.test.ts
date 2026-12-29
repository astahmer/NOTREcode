import { describe, expect, it } from '@effect/vitest'
import { Context, Effect, FileSystem, Layer, Path, Ref, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { stat } from '../support/node-sync.ts'
import { join, mkdtemp } from '../support/node-sync.ts'
import { tmpdir } from '../support/node-sync.ts'
import { PluginControl } from '@notrecode/runtime-contracts/services'
import type { PluginControlShape } from '@notrecode/runtime-contracts/services'
import { makeNodeSpawner, nodeFileSystem } from '../support/node-platform.ts'
import { deviceCockpitPluginId } from '../../src/domain/device-cockpit-identity.ts'
import { DeviceOperationFailed } from '../../src/domain/device-errors.ts'
import type { DevicePlatform } from '../../src/domain/device-values.ts'
import { AgentCommands } from '../../src/server/agent-commands.ts'
import { DeviceHub } from '../../src/server/device-hub.ts'
import { DevicePlatformAndroid, DevicePlatformIos } from '../../src/server/device-platform.ts'
import type { DevicePlatformShape } from '../../src/server/device-platform.ts'
import { DeviceService } from '../../src/server/device-service.ts'
import { layerRealDeviceTools, makeLayerRealDeviceHub, makeLayerRealDeviceService, makeLayerRealDeviceTools } from '../../src/server/device-service-layer.ts'
import { makeNoopAgentCommands } from '../../src/server/device-service-real.ts'
import { DeviceTools } from '../../src/server/device-tools.ts'

const unavailable = () => Effect.fail(new DeviceOperationFailed({ message: 'Test platform is unavailable.' }))

const testPlatform = (platform: DevicePlatform): DevicePlatformShape => ({
  platform,
  availability: Effect.succeed({ available: false, reason: 'Test platform is unavailable.', listIncomplete: false }),
  list: unavailable(),
  start: () => unavailable(),
  shutDown: () => unavailable(),
  detail: () => unavailable(),
  action: () => unavailable(),
  screenshot: () => unavailable(),
  accessibility: () => unavailable(),
  eventLog: () => Stream.fail(new DeviceOperationFailed({ message: 'Test platform is unavailable.' })),
  foregroundApp: () => Stream.fail(new DeviceOperationFailed({ message: 'Test platform is unavailable.' })),
  liveFrames: () => Stream.fail(new DeviceOperationFailed({ message: 'Test platform is unavailable.' })),
  input: () => unavailable(),
})

const tempDir = () => Effect.promise(() => mkdtemp(join(tmpdir(), 'device-layers-')))

const baseServices = Layer.mergeAll(
  Layer.succeed(FileSystem.FileSystem, nodeFileSystem),
  Path.layer,
  Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, makeNodeSpawner()),
)

describe('real device layers', () => {
  it.effect('a platform layer built from DeviceTools and DeviceHub receives the same instances as the service', () =>
    Effect.gen(function* () {
      const dir = yield* tempDir()
      const dataDir = join(dir, 'data')
      const capturedHub = yield* Ref.make<DeviceHub['Service'] | null>(null)
      const capturedTools = yield* Ref.make<DeviceTools['Service'] | null>(null)
      const toolsLayer = makeLayerRealDeviceTools({ dataDir, npmPath: join(dir, 'missing-npm') })
      const hubLayer = makeLayerRealDeviceHub({ dataDir })
      const serviceLayer = makeLayerRealDeviceService({ dataDir })
      const iosLayer = Layer.effect(
        DevicePlatformIos,
        Effect.gen(function* () {
          const hub = yield* DeviceHub
          const tools = yield* DeviceTools
          yield* Ref.set(capturedHub, hub)
          yield* Ref.set(capturedTools, tools)

          return testPlatform('ios')
        }),
      )
      const androidLayer = Layer.succeed(DevicePlatformAndroid, testPlatform('android'))
      const commandsLayer = Layer.succeed(AgentCommands, makeNoopAgentCommands())
      const baseLayer = Layer.provideMerge(hubLayer, toolsLayer)
      const platformsAndCommands = Layer.mergeAll(iosLayer, androidLayer, commandsLayer)
      const serviceWithPlatforms = serviceLayer.pipe(Layer.provideMerge(platformsAndCommands))
      const allLayers = serviceWithPlatforms.pipe(Layer.provideMerge(baseLayer), Layer.provideMerge(baseServices))
      const context = yield* Effect.scoped(Layer.build(allLayers))
      const hub = Context.get(context, DeviceHub)
      const tools = Context.get(context, DeviceTools)
      const service = Context.get(context, DeviceService)
      expect(yield* Ref.get(capturedHub)).toBe(hub)
      expect(yield* Ref.get(capturedTools)).toBe(tools)
      expect(service).toBeDefined()
      if (service.stop !== undefined) {
        yield* service.stop
      }
      const platform: DevicePlatformShape = testPlatform('ios')
      expect(platform.platform).toBe('ios')
    }),
  )

  it.effect('fails with a clear message when no plugin home and no data directory are known', () =>
    Effect.gen(function* () {
      const result = yield* Effect.result(Effect.scoped(Layer.build(layerRealDeviceTools).pipe(Effect.provide(baseServices))))
      expect(result._tag).toBe('Failure')
      if (result._tag === 'Failure') {
        expect(result.failure).toMatchObject({ _tag: 'DeviceOperationFailed' })
        if (result.failure._tag === 'DeviceOperationFailed') {
          expect(result.failure.message).toContain('data folder')
          expect(result.failure.message).toContain('home')
        }
      }
    }),
  )

  it.effect('uses the plugin id under the provided home for its data folder', () =>
    Effect.gen(function* () {
      const dir = yield* tempDir()
      // SAFETY: the layer only reads home from PluginControl; the rest of the service shape is not touched.
      const env = Layer.mergeAll(baseServices, Layer.succeed(PluginControl, { home: dir, project: null } as unknown as PluginControlShape))
      const context = yield* Effect.scoped(Layer.build(layerRealDeviceTools).pipe(Effect.provide(env)))
      expect(Context.get(context, DeviceTools)).toBeDefined()
      const dataFolder = join(dir, 'plugins', deviceCockpitPluginId, 'data')
      expect((yield* Effect.promise(() => stat(dataFolder))).isDirectory()).toBe(true)
    }),
  )
})
