import { Schema } from 'effect'
import { DeviceAction } from './device-actions.ts'
import { DevicePlatforms, DeviceSession, ServiceStatus } from './device-state.ts'
import { Device, DeviceId, DevicePlatform } from './device-values.ts'

export const DeviceTargetRequest = Schema.Struct({ threadId: Schema.NonEmptyString, deviceId: DeviceId })
export type DeviceTargetRequest = typeof DeviceTargetRequest.Type

export const DeviceActionRequest = Schema.Struct({ threadId: Schema.NonEmptyString, deviceId: DeviceId, action: DeviceAction })
export type DeviceActionRequest = typeof DeviceActionRequest.Type

export const OpenDeviceRequest = Schema.Struct({
  threadId: Schema.NonEmptyString,
  deviceId: DeviceId,
  platform: DevicePlatform,
})
export type OpenDeviceRequest = typeof OpenDeviceRequest.Type

export const CloseDeviceRequest = Schema.Struct({
  threadId: Schema.NonEmptyString,
  deviceId: Schema.optionalKey(DeviceId),
  shutdown: Schema.optionalKey(Schema.Boolean),
})
export type CloseDeviceRequest = typeof CloseDeviceRequest.Type

export const CloseDeviceResult = Schema.Struct({
  closedSessions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  poweredOff: Schema.Boolean,
})
export type CloseDeviceResult = typeof CloseDeviceResult.Type

export const ShutDownDeviceRequest = Schema.Struct({ deviceId: DeviceId, platform: DevicePlatform })
export type ShutDownDeviceRequest = typeof ShutDownDeviceRequest.Type

export const ShutDownDeviceResult = Schema.Struct({ poweredOff: Schema.Literal(true) })
export type ShutDownDeviceResult = typeof ShutDownDeviceResult.Type

export const DeviceListResult = Schema.Struct({
  service: ServiceStatus,
  platforms: DevicePlatforms,
  devices: Schema.Array(Device),
  open: Schema.Array(DeviceSession),
})
export type DeviceListResult = typeof DeviceListResult.Type

export const DeviceOpenInput = Schema.Struct({
  deviceId: Schema.optionalKey(DeviceId),
  platform: Schema.optionalKey(DevicePlatform),
})
export type DeviceOpenInput = typeof DeviceOpenInput.Type

export const DeviceOpenResult = Schema.Struct({
  device: Device,
  guide: Schema.String,
  command: Schema.NonEmptyString,
})
export type DeviceOpenResult = typeof DeviceOpenResult.Type

export const DeviceScreenshotResult = Schema.Struct({
  uri: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
  mediaType: Schema.Literal('image/png'),
  width: Schema.Int.check(Schema.isGreaterThan(0)),
  height: Schema.Int.check(Schema.isGreaterThan(0)),
})
export type DeviceScreenshotResult = typeof DeviceScreenshotResult.Type

export const DeviceAgentCloseInput = Schema.Struct({
  deviceId: Schema.optionalKey(DeviceId),
  shutdown: Schema.optionalKey(Schema.Boolean),
})
export type DeviceAgentCloseInput = typeof DeviceAgentCloseInput.Type

export const AgentCommandBinding = Schema.Struct({
  command: Schema.NonEmptyString,
  threadId: Schema.NonEmptyString,
  deviceId: DeviceId,
  platform: DevicePlatform,
  createdAt: Schema.Finite,
})
export type AgentCommandBinding = typeof AgentCommandBinding.Type

export const PlatformListResult = Schema.Struct({
  devices: Schema.Array(Device),
  incomplete: Schema.Boolean,
  detail: Schema.NullOr(Schema.String),
})
export type PlatformListResult = typeof PlatformListResult.Type
