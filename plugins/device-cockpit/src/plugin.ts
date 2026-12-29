import { contribute } from '@notrecode/kernel/contribution'
import { KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools, toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { contributeHttpStream } from '@notrecode/runtime-contracts/http-streams'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import type { UiDeclaration } from '@notrecode/runtime-contracts/ui'
import { Context, Effect, Layer, Path } from 'effect'
import { deviceAgentOperations } from './contracts/device-agent-operations.ts'
import { deviceCockpitOperations } from './contracts/device-cockpit-operations.ts'
import { deviceCockpitLiveVideo } from './contracts/operations/live-video.ts'
import { deviceCockpitPluginId } from './domain/device-cockpit-identity.ts'
import { layerAgentCommands } from './server/agent-commands-layer.ts'
import { agentInstructionsContribution } from './server/agent-instructions-contribution.ts'
import { filterDeviceAgentExposuresForCaller } from './server/device-agent-exposure.ts'
import { layerDevicePlatformAndroid } from './server/device-platform-android.ts'
import { layerDevicePlatformIos } from './server/device-platform-ios.ts'
import { DeviceService } from './server/device-service.ts'
import { resolveDeviceDataDir, layerRealDeviceHub, layerRealDeviceService, layerRealDeviceTools } from './server/device-service-layer.ts'
import { DeviceTools } from './server/device-tools.ts'
import { deviceAgentHandlerEntries, pageHandlerEntries } from './server/handlers/index.ts'
import { pageContributions } from './server/plugin-contributions.ts'
import { threadCleanupContributions } from './server/thread-observers.ts'
import { deviceAgentExposures } from './exposures/agent.ts'
import { deviceCockpitViewExposures } from './exposures/index.ts'
import { deviceCockpitUiContributions } from './ui-metadata.ts'

export interface DeviceCockpitPluginOptions<E = never, R = never> {
  readonly deviceServiceLayer: Layer.Layer<DeviceService, E, R>
  readonly extraUiContributions?: ReadonlyArray<UiDeclaration>
}

export const buildDeviceCockpitPlugin = <E = never, R = never>(options: DeviceCockpitPluginOptions<E, R>) =>
  definePlugin({
    id: deviceCockpitPluginId,
    version: '0.1.0',
    operations: [...deviceCockpitOperations, ...deviceAgentOperations],
    setup: Effect.gen(function* () {
      const services = yield* Layer.build(options.deviceServiceLayer)
      const deviceService = Context.get(services, DeviceService)
      const shutdown = Effect.gen(function* () {
        if (deviceService.stop !== undefined) {
          yield* deviceService.stop.pipe(Effect.ignore)
        }
        yield* deviceService.agentCommands.endAll.pipe(Effect.ignore)
      })
      yield* Effect.addFinalizer(() => shutdown)
      const handle = yield* KernelHandle
      yield* Effect.forkScoped(handle.retired.pipe(Effect.andThen(shutdown)))
      const agentEntries = yield* deviceAgentHandlerEntries(deviceService)

      return [
        ...pageContributions([...pageHandlerEntries(deviceService), ...agentEntries]),
        ...threadCleanupContributions(deviceService),
        whenLoaded(exposeTools({ name: deviceCockpitPluginId, entries: deviceCockpitViewExposures })),
        whenLoaded(agentInstructionsContribution(deviceService)),
        whenLoaded(exposeTools({ name: `${deviceCockpitPluginId}-agent`, entries: deviceAgentExposures })),
        whenLoaded(
          contribute(toolsExposed).finalize({
            name: 'device-agent-access',
            map: entries =>
              Effect.gen(function* () {
                const settings = yield* deviceService.readSettings
                return yield* filterDeviceAgentExposuresForCaller(entries, settings)
              }),
          }),
        ),
        contributeHttpStream({
          plugin: deviceCockpitPluginId,
          entries: [
            {
              plugin: deviceCockpitPluginId,
              path: 'live',
              operation: deviceCockpitLiveVideo.id,
              description: 'The framed live video stream of a device; the ticket in the URL is the credential.',
              authorization: 'plugin-link',
              query: ['ticket'],
              contentType: { default: 'application/octet-stream' },
              statuses: { LiveTicketRefused: 403, DevicesOff: 503 },
            },
          ],
        }),
        contributeUi({ plugin: deviceCockpitPluginId, entries: [...deviceCockpitUiContributions, ...(options.extraUiContributions ?? [])] }),
      ]
    }),
  })

const baseLayer = layerRealDeviceHub.pipe(Layer.provideMerge(layerRealDeviceTools))

const agentCommandsLayer = Layer.unwrap(
  Effect.gen(function* () {
    const path = yield* Path.Path
    const tools = yield* DeviceTools
    const dataDir = yield* resolveDeviceDataDir(path)

    return layerAgentCommands({
      dataDir,
      agentEntryPath: tools.entryPath('agent'),
    })
  }),
)

const platformsLayer = Layer.provideMerge(Layer.mergeAll(layerDevicePlatformIos, layerDevicePlatformAndroid, agentCommandsLayer), baseLayer)

const deviceServiceLayer = layerRealDeviceService.pipe(Layer.provide(platformsLayer))

export const deviceCockpitPlugin = buildDeviceCockpitPlugin({ deviceServiceLayer })
