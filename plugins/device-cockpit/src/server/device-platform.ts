import { Context } from 'effect'
import type { Effect, Stream } from 'effect'
import { deviceCockpitPluginId } from '../domain/device-cockpit-identity.ts'
import type { DeviceAction } from '../domain/device-actions.ts'
import type { DeviceDetail } from '../domain/device-detail.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import type { AccessibilitySnapshot, DeviceEventLogEntry, DeviceForegroundApp } from '../domain/device-info.ts'
import type { LiveInputEvent } from '../domain/device-input.ts'
import type { LiveFrame, LiveMedia } from '../domain/device-live.ts'
import type { PlatformListResult } from '../domain/device-agent.ts'
import type { PlatformSupport } from '../domain/device-state.ts'
import type { Device, DeviceId, DevicePlatform } from '../domain/device-values.ts'

export interface PlatformStartInput {
  readonly deviceId: DeviceId
  readonly name: string
  readonly booted: boolean
}

export interface PlatformLiveRequest {
  readonly deviceId: DeviceId
  readonly media: LiveMedia
  readonly viewerId: string
}

export interface DevicePlatformShape {
  readonly platform: DevicePlatform
  readonly availability: Effect.Effect<PlatformSupport, DeviceCockpitOperationError>
  readonly list: Effect.Effect<PlatformListResult, DeviceCockpitOperationError>
  readonly start: (input: PlatformStartInput) => Effect.Effect<Device, DeviceCockpitOperationError>
  readonly shutDown: (deviceId: DeviceId) => Effect.Effect<void, DeviceCockpitOperationError>
  readonly detail: (deviceId: DeviceId) => Effect.Effect<DeviceDetail, DeviceCockpitOperationError>
  readonly action: (deviceId: DeviceId, action: DeviceAction) => Effect.Effect<DeviceDetail, DeviceCockpitOperationError>
  readonly screenshot: (deviceId: DeviceId) => Effect.Effect<Uint8Array, DeviceCockpitOperationError>
  readonly accessibility: (deviceId: DeviceId) => Effect.Effect<AccessibilitySnapshot, DeviceCockpitOperationError>
  readonly eventLog: (deviceId: DeviceId) => Stream.Stream<DeviceEventLogEntry, DeviceCockpitOperationError>
  readonly foregroundApp: (deviceId: DeviceId) => Stream.Stream<DeviceForegroundApp, DeviceCockpitOperationError>
  readonly liveFrames: (request: PlatformLiveRequest) => Stream.Stream<LiveFrame, DeviceCockpitOperationError>
  readonly input: (deviceId: DeviceId, events: ReadonlyArray<LiveInputEvent>) => Effect.Effect<void, DeviceCockpitOperationError>
}

export class DevicePlatformIos extends Context.Service<DevicePlatformIos, DevicePlatformShape>()(`${deviceCockpitPluginId}/server/DevicePlatformIos`) {}

export class DevicePlatformAndroid extends Context.Service<DevicePlatformAndroid, DevicePlatformShape>()(
  `${deviceCockpitPluginId}/server/DevicePlatformAndroid`,
) {}
