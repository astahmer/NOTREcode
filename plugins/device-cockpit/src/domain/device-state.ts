import { Schema } from 'effect'
import { DeviceToolProgresses, missingDeviceToolProgresses } from './device-tools.ts'
import { Device, DeviceId, DevicePlatform } from './device-values.ts'

const DeviceServicePhase = Schema.Literals(['disabled', 'idle', 'installing', 'starting', 'ready', 'failed'])
type DeviceServicePhase = typeof DeviceServicePhase.Type

export const ServiceStatus = Schema.Struct({
  state: DeviceServicePhase,
  detail: Schema.NullOr(Schema.String),
})
export type ServiceStatus = typeof ServiceStatus.Type

export const PlatformSupport = Schema.Struct({
  available: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
  listIncomplete: Schema.Boolean,
})
export type PlatformSupport = typeof PlatformSupport.Type

export const DevicePlatforms = Schema.Struct({
  ios: PlatformSupport,
  android: PlatformSupport,
})
export type DevicePlatforms = typeof DevicePlatforms.Type

export const StartingDevice = Schema.Struct({
  threadId: Schema.NonEmptyString,
  deviceId: DeviceId,
  platform: DevicePlatform,
  name: Schema.String,
})
export type StartingDevice = typeof StartingDevice.Type

export const OpenedBy = Schema.Literals(['person', 'agent'])
export type OpenedBy = typeof OpenedBy.Type

export const DeviceSession = Schema.Struct({
  threadId: Schema.NonEmptyString,
  deviceId: DeviceId,
  platform: DevicePlatform,
  openedAt: Schema.Finite,
  openedBy: OpenedBy,
  openedAs: Schema.optionalKey(DeviceId),
})
export type DeviceSession = typeof DeviceSession.Type

export const DeviceCockpitState = Schema.Struct({
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  service: ServiceStatus,
  platforms: DevicePlatforms,
  devices: Schema.Array(Device),
  starting: Schema.Array(StartingDevice),
  sessions: Schema.Array(DeviceSession),
  tools: DeviceToolProgresses,
})
export type DeviceCockpitState = typeof DeviceCockpitState.Type

const offPlatformSupport: PlatformSupport = { available: false, reason: 'Devices are off.', listIncomplete: false }

export const offPlatforms: DevicePlatforms = {
  ios: offPlatformSupport,
  android: offPlatformSupport,
}

export const initialDeviceCockpitState = (): DeviceCockpitState => ({
  revision: 0,
  service: { state: 'disabled', detail: null },
  platforms: offPlatforms,
  devices: [],
  starting: [],
  sessions: [],
  tools: missingDeviceToolProgresses,
})
