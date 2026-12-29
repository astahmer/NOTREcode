import { Context } from 'effect'
import type { Effect } from 'effect'
import type { AgentCommandBinding } from '../domain/device-agent.ts'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import type { DeviceId, DevicePlatform } from '../domain/device-values.ts'

export interface AgentCommandTarget {
  readonly threadId: string
  readonly deviceId: DeviceId
  readonly platform: DevicePlatform
}

export interface AgentCommandsShape {
  readonly active: Effect.Effect<ReadonlyArray<AgentCommandBinding>>
  readonly create: (
    target: AgentCommandTarget,
    authorize?: Effect.Effect<void, DeviceCockpitOperationError>,
  ) => Effect.Effect<AgentCommandBinding, DeviceCockpitOperationError>
  readonly endForThread: (
    threadId: string,
    condition?: Effect.Effect<boolean>,
  ) => Effect.Effect<ReadonlyArray<AgentCommandBinding>, DeviceCockpitOperationError>
  readonly endForDevice: (
    deviceId: DeviceId,
    condition?: Effect.Effect<boolean>,
  ) => Effect.Effect<ReadonlyArray<AgentCommandBinding>, DeviceCockpitOperationError>
  readonly endForSession: (
    threadId: string,
    deviceId: DeviceId,
    condition?: Effect.Effect<boolean>,
  ) => Effect.Effect<ReadonlyArray<AgentCommandBinding>, DeviceCockpitOperationError>
  readonly endAll: Effect.Effect<ReadonlyArray<AgentCommandBinding>, DeviceCockpitOperationError>
}

export class AgentCommands extends Context.Service<AgentCommands, AgentCommandsShape>()(`${deviceCockpitPluginId}/server/AgentCommands`) {}
