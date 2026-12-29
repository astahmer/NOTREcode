import { Effect } from 'effect'
import type { DevicePlatforms } from './device-state.ts'
import { DeviceNotFound, DevicePlatformUnavailable, deviceChoiceNeededError, deviceNotFoundError } from './device-errors.ts'
import type { DeviceCockpitOperationError } from './device-errors.ts'
import type { Device, DeviceId, DevicePlatform } from './device-values.ts'
import { platformLabel } from './device-values.ts'

export interface ChooseAgentDeviceInput {
  readonly devices: ReadonlyArray<Device>
  readonly platforms: DevicePlatforms
  readonly deviceId?: DeviceId
  readonly platform?: DevicePlatform
}

const sameDevice = (device: Device, requested: DeviceId, platform: DevicePlatform | undefined): boolean =>
  (platform === undefined || device.platform === platform) &&
  (device.id === requested || (device.platform === 'android' && !device.physical && device.name === requested))

const pickCandidate = (candidates: ReadonlyArray<Device>): Effect.Effect<Device, DeviceCockpitOperationError> => {
  const first = candidates[0]
  if (first === undefined) {
    return Effect.fail(deviceNotFoundError())
  }
  return Effect.succeed(candidates.find(candidate => candidate.booted) ?? first)
}

export const chooseAgentDevice = (input: ChooseAgentDeviceInput): Effect.Effect<Device, DeviceCockpitOperationError> => {
  if (input.deviceId !== undefined) {
    const requested = input.deviceId
    const device = input.devices.find(candidate => sameDevice(candidate, requested, input.platform))
    return device === undefined ? Effect.fail(deviceNotFoundError(requested)) : Effect.succeed(device)
  }
  if (input.platform !== undefined) {
    const support = input.platforms[input.platform]
    if (!support.available) {
      return Effect.fail(
        new DevicePlatformUnavailable({
          message: `${platformLabel(input.platform)} devices are unavailable${support.reason === null ? '' : `: ${support.reason}`}. Call device_list to see why.`,
        }),
      )
    }
    const candidates = input.devices.filter(device => device.platform === input.platform)
    if (candidates.length === 0) {
      return Effect.fail(new DeviceNotFound({ message: `No ${platformLabel(input.platform)} devices were found. Call device_list to see why.` }))
    }
    return pickCandidate(candidates)
  }
  const candidates = input.devices
  if (candidates.length === 0) {
    return Effect.fail(deviceNotFoundError())
  }
  const hasIos = candidates.some(device => device.platform === 'ios')
  const hasAndroid = candidates.some(device => device.platform === 'android')
  if (hasIos && hasAndroid) {
    return Effect.fail(deviceChoiceNeededError())
  }
  return pickCandidate(candidates)
}
