/* oxlint-disable antislop/no-export-bag -- the layer builders are the plugin's server wiring and are used together by its registration and tests; a namespace class would only wrap them. */
import { Effect, FileSystem, Layer, Option, Path } from 'effect'
import { Host } from '@notrecode/host'
import { ChildProcessSpawner } from 'effect/process'
import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { DeviceOperationFailed } from '../domain/device-errors.ts'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'
import { AgentCommands } from './agent-commands.ts'
import { DeviceHub } from './device-hub.ts'
import type { RealDeviceHubOptions } from './device-hub-real.ts'
import { makeRealDeviceHub } from './device-hub-real.ts'
import { DevicePlatformAndroid, DevicePlatformIos } from './device-platform.ts'
import { DeviceService } from './device-service.ts'
import { makeRealDeviceService } from './device-service-real.ts'
import { DeviceTools } from './device-tools.ts'
import type { RealDeviceToolsOptions } from './device-tools-real.ts'
import { makeRealDeviceTools } from './device-tools-real.ts'

export interface LayerRealDeviceToolsOptions {
  readonly dataDir?: string
  readonly nodePath?: string
  readonly npmPath?: string
  readonly fetchImpl?: (url: string, signal?: AbortSignal) => Promise<Response>
  readonly helperChecksum?: string
  readonly helperDownloadTimeoutMs?: number
}

export interface LayerRealDeviceHubOptions {
  readonly dataDir?: string
  readonly nodePath?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly httpRequest?: RealDeviceHubOptions['httpRequest']
  readonly httpStreamRequest?: RealDeviceHubOptions['httpStreamRequest']
  readonly listProcesses?: RealDeviceHubOptions['listProcesses']
  readonly readEnvironment?: RealDeviceHubOptions['readEnvironment']
  readonly killProcessGroup?: RealDeviceHubOptions['killProcessGroup']
  readonly readyTimeoutMs?: number
  readonly pollIntervalMs?: number
  readonly restartBaseDelayMs?: number
  readonly restartMaxDelayMs?: number
  readonly maxRestarts?: number
  readonly socketConnectTimeoutMs?: number
}

export interface LayerRealDeviceServiceOptions {
  readonly dataDir?: string
  readonly maxStreamMs?: number
}

export const resolveDeviceDataDir = Effect.fn('device data dir resolve')(function* (
  path: Path.Path,
  override?: string,
): Effect.fn.Return<string, DeviceOperationFailed> {
  if (override !== undefined) {
    return override
  }
  const control = yield* Effect.serviceOption(PluginControl)
  const runtimeConfig = yield* Effect.serviceOption(RuntimeConfig)
  const home = Option.isSome(control) ? control.value.home : Option.isSome(runtimeConfig) ? runtimeConfig.value.home : ''
  if (home === '') {
    return yield* Effect.fail(
      new DeviceOperationFailed({
        message: 'Device Cockpit cannot find its plugin data folder because NOTREcode did not provide its home folder.',
      }),
    )
  }

  return path.join(home, 'plugins', deviceCockpitPluginId, 'data')
})

export const makeLayerRealDeviceTools = (
  options: LayerRealDeviceToolsOptions = {},
): Layer.Layer<DeviceTools, DeviceOperationFailed, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> =>
  Layer.effect(
    DeviceTools,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const host = yield* Host
      const dataDir = yield* resolveDeviceDataDir(path, options.dataDir)
      const toolsOptions: RealDeviceToolsOptions = {
        dataDir,
        fs,
        path,
        spawner,
        nodePath: options.nodePath ?? host.execPath,
        ...(options.npmPath === undefined ? null : { npmPath: options.npmPath }),
        ...(options.fetchImpl === undefined ? null : { fetchImpl: options.fetchImpl }),
        ...(options.helperChecksum === undefined ? null : { helperChecksum: options.helperChecksum }),
        ...(options.helperDownloadTimeoutMs === undefined ? null : { helperDownloadTimeoutMs: options.helperDownloadTimeoutMs }),
      }
      return yield* makeRealDeviceTools(toolsOptions)
    }),
  )

export const layerRealDeviceTools = makeLayerRealDeviceTools()

export const makeLayerRealDeviceHub = (
  options: LayerRealDeviceHubOptions = {},
): Layer.Layer<DeviceHub, DeviceOperationFailed, DeviceTools | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> =>
  Layer.effect(
    DeviceHub,
    Effect.gen(function* () {
      const tools = yield* DeviceTools
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const dataDir = yield* resolveDeviceDataDir(path, options.dataDir)
      return yield* makeRealDeviceHub({
        tools,
        dataDir,
        fs,
        path,
        spawner,
        ...(options.nodePath === undefined ? null : { nodePath: options.nodePath }),
        ...(options.env === undefined ? null : { env: options.env }),
        ...(options.httpRequest === undefined ? null : { httpRequest: options.httpRequest }),
        ...(options.httpStreamRequest === undefined ? null : { httpStreamRequest: options.httpStreamRequest }),
        ...(options.listProcesses === undefined ? null : { listProcesses: options.listProcesses }),
        ...(options.readEnvironment === undefined ? null : { readEnvironment: options.readEnvironment }),
        ...(options.killProcessGroup === undefined ? null : { killProcessGroup: options.killProcessGroup }),
        ...(options.readyTimeoutMs === undefined ? null : { readyTimeoutMs: options.readyTimeoutMs }),
        ...(options.pollIntervalMs === undefined ? null : { pollIntervalMs: options.pollIntervalMs }),
        ...(options.restartBaseDelayMs === undefined ? null : { restartBaseDelayMs: options.restartBaseDelayMs }),
        ...(options.restartMaxDelayMs === undefined ? null : { restartMaxDelayMs: options.restartMaxDelayMs }),
        ...(options.maxRestarts === undefined ? null : { maxRestarts: options.maxRestarts }),
        ...(options.socketConnectTimeoutMs === undefined ? null : { socketConnectTimeoutMs: options.socketConnectTimeoutMs }),
      })
    }),
  )

export const layerRealDeviceHub = makeLayerRealDeviceHub()

export const makeLayerRealDeviceService = (
  options: LayerRealDeviceServiceOptions = {},
): Layer.Layer<
  DeviceService,
  DeviceOperationFailed,
  DeviceTools | DeviceHub | DevicePlatformIos | DevicePlatformAndroid | AgentCommands | FileSystem.FileSystem | Path.Path
> =>
  Layer.effect(
    DeviceService,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dataDir = yield* resolveDeviceDataDir(path, options.dataDir)
      const tools = yield* DeviceTools
      const hub = yield* DeviceHub
      const platformIos = yield* DevicePlatformIos
      const platformAndroid = yield* DevicePlatformAndroid
      const agentCommands = yield* AgentCommands
      return yield* makeRealDeviceService({
        dataDir,
        fs,
        path,
        tools,
        hub,
        platformIos,
        platformAndroid,
        agentCommands,
        ...(options.maxStreamMs === undefined ? null : { maxStreamMs: options.maxStreamMs }),
      })
    }),
  )

export const layerRealDeviceService = makeLayerRealDeviceService()
