import { Context } from 'effect'
import type { Effect, Stream } from 'effect'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import type { DeviceToolCancelResult, DeviceToolInstallResult, DeviceToolName, DeviceToolPlan, DeviceToolProgresses } from '../domain/device-tools.ts'

export interface DeviceToolsShape {
  readonly plan: Effect.Effect<DeviceToolPlan, DeviceCockpitOperationError>
  readonly install: (tool: DeviceToolName) => Effect.Effect<DeviceToolInstallResult, DeviceCockpitOperationError>
  readonly cancel: (tool: DeviceToolName) => Effect.Effect<DeviceToolCancelResult, DeviceCockpitOperationError>
  readonly changes: Stream.Stream<DeviceToolProgresses, DeviceCockpitOperationError>
  readonly entryPath: (tool: DeviceToolName) => Effect.Effect<string | null, DeviceCockpitOperationError>
}

export class DeviceTools extends Context.Service<DeviceTools, DeviceToolsShape>()(`${deviceCockpitPluginId}/server/DeviceTools`) {}
