import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'
import type { ServiceStatus } from '../domain/device-state.ts'
import { Context } from 'effect'
import type { Effect, Schema, Scope, Stream } from 'effect'

type HubHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export interface HubRequest {
  readonly method: HubHttpMethod
  readonly path: string
  readonly body?: Schema.Json
  readonly headers?: Readonly<Record<string, string>>
}

export interface HubResponse {
  readonly status: number
  readonly contentType: string | null
  readonly body: Uint8Array
}

export interface HubStreamResponse {
  readonly status: number
  readonly contentType: string | null
  readonly chunks: Stream.Stream<Uint8Array, DeviceCockpitOperationError>
}

export interface HubSocketRequest {
  readonly path: string
  readonly headers?: Readonly<Record<string, string>>
}

export interface HubSocket {
  readonly send: (message: Uint8Array | string) => Effect.Effect<void, DeviceCockpitOperationError>
  readonly messages: Stream.Stream<Uint8Array | string, DeviceCockpitOperationError>
  readonly close: Effect.Effect<void>
}

export interface DeviceHubShape {
  readonly ensureReady: Effect.Effect<ServiceStatus, DeviceCockpitOperationError>
  readonly stop: Effect.Effect<void, DeviceCockpitOperationError>
  readonly statusChanges: Stream.Stream<ServiceStatus, DeviceCockpitOperationError>
  readonly call: (request: HubRequest) => Effect.Effect<HubResponse, DeviceCockpitOperationError>
  readonly openStream: (request: HubRequest) => Effect.Effect<HubStreamResponse, DeviceCockpitOperationError, Scope.Scope>
  readonly openSocket: (request: HubSocketRequest) => Effect.Effect<HubSocket, DeviceCockpitOperationError>
}

export class DeviceHub extends Context.Service<DeviceHub, DeviceHubShape>()(`${deviceCockpitPluginId}/server/DeviceHub`) {}
