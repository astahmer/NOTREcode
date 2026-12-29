/* oxlint-disable antislop/no-export-bag -- the device list's pure helpers: the panel view, the panel commands, the query layer and the tests read them together, and a namespace class would only add a level between a device row and its label. */
import { explainError } from '@notrecode/web-plugin/errors'
import { Option, Schema } from 'effect'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'
import type { DeviceCockpitState, DeviceSession, StartingDevice } from '../../domain/device-state.ts'
import type { Device, DeviceId, DevicePlatform } from '../../domain/device-values.ts'
import { platformLabel } from '../../domain/device-values.ts'

const deviceHostLabel = 'Device host'

export interface DeviceTarget {
  readonly platform: DevicePlatform
  readonly deviceId: DeviceId
}

interface DeviceGroup {
  readonly platform: DevicePlatform
  readonly heading: string
  readonly devices: ReadonlyArray<Device>
}

interface IncompleteWarning {
  readonly signature: string
  readonly text: string
  readonly detail: string
}

interface UnavailableNote {
  readonly platform: DevicePlatform
  readonly text: string
}

interface TargetSnapshot {
  readonly session: DeviceSession | undefined
  readonly device: Device | undefined
  readonly starting: StartingDevice | undefined
}

const platformOrder: ReadonlyArray<DevicePlatform> = ['ios', 'android']

export const stoppingKey = (platform: DevicePlatform, deviceId: DeviceId | string): string => `${platform}:${deviceId}`

export const isStoppable = (device: Device): boolean => device.booted && !device.physical

export const runningNonPhysical = (devices: ReadonlyArray<Device>): ReadonlyArray<Device> => devices.filter(isStoppable)

const sortedDevices = (devices: ReadonlyArray<Device>): ReadonlyArray<Device> =>
  [...devices].sort((left, right) => Number(right.booted) - Number(left.booted) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id))

export const deviceGroups = (devices: ReadonlyArray<Device>): ReadonlyArray<DeviceGroup> =>
  platformOrder.flatMap(platform => {
    const inPlatform = sortedDevices(devices.filter(candidate => candidate.platform === platform))
    if (inPlatform.length === 0) {
      return []
    }
    const physical = inPlatform.some(candidate => candidate.physical)
    const heading = platform === 'ios' ? (physical ? 'iOS Devices' : 'iOS Simulators') : physical ? 'Android Devices' : 'Android Emulators'
    return [{ platform, heading, devices: inPlatform }]
  })

export const deviceMeta = (device: Device): string =>
  [deviceHostLabel, device.version, ...(device.physical ? ['Physical'] : []), device.booted ? 'Running' : 'Stopped'].join(' · ')

export const deviceDescription = (device: Device): string => `${deviceHostLabel} · ${device.version}`

const startingEntries = (state: DeviceCockpitState, threadId: string): ReadonlyArray<StartingDevice> =>
  state.starting.filter(entry => entry.threadId === threadId)

export const bootingBannerText = (state: DeviceCockpitState, threadId: string): string | null => {
  const names = startingEntries(state, threadId).map(entry => entry.name)
  return names.length === 0 ? null : `Starting ${names.join(', ')}… This can take a minute.`
}

const sessionForTarget = (state: DeviceCockpitState, threadId: string, target: DeviceTarget): DeviceSession | undefined =>
  state.sessions.find(
    candidate =>
      candidate.threadId === threadId &&
      candidate.platform === target.platform &&
      (candidate.deviceId === target.deviceId || candidate.openedAs === target.deviceId),
  )

export const targetSnapshot = (state: DeviceCockpitState, threadId: string, target: DeviceTarget, resolvedId?: DeviceId | null): TargetSnapshot => {
  const session = sessionForTarget(state, threadId, target)
  const ids = [session?.deviceId, target.deviceId, session?.openedAs, resolvedId ?? undefined].filter((value): value is DeviceId => value !== undefined)
  const device = ids.flatMap(id => state.devices.filter(candidate => candidate.platform === target.platform && candidate.id === id))[0]
  const starting = state.starting.find(entry => entry.threadId === threadId && entry.platform === target.platform && entry.deviceId === target.deviceId)
  return { session, device, starting }
}

export const targetStopped = (input: { readonly wasBooted: boolean; readonly hadSession: boolean; readonly nextDevice: Device | undefined }): boolean =>
  input.nextDevice !== undefined && !input.nextDevice.booted && (input.wasBooted || input.hadSession)

export const devicePanelTitle = (target: DeviceTarget | null, deviceName: string): string => (target === null || deviceName === '' ? 'Device' : deviceName)

const incompletePlatforms = (state: DeviceCockpitState): ReadonlyArray<DevicePlatform> =>
  platformOrder.filter(platform => state.platforms[platform].listIncomplete)

export const incompleteWarning = (state: DeviceCockpitState): IncompleteWarning | null => {
  const incomplete = incompletePlatforms(state)
  if (incomplete.length === 0) {
    return null
  }
  const labels = incomplete.map(platformLabel)
  const text =
    labels.length === 1
      ? `${labels[0]} list on this environment may be incomplete.`
      : `${labels[0]} and ${labels[1]} lists on this environment may be incomplete.`
  const details = incomplete.map(platform => state.platforms[platform].reason?.trim() ?? '').filter(detail => detail !== '')
  return {
    signature: JSON.stringify(state.platforms),
    text,
    detail: details.length === 0 ? 'No detail was reported.' : details.join('\n'),
  }
}

export const unavailableNotes = (state: DeviceCockpitState): ReadonlyArray<UnavailableNote> =>
  platformOrder.flatMap(platform => {
    const support = state.platforms[platform]
    if (support.available) {
      return []
    }
    const label = platformLabel(platform)
    const reason = support.reason?.trim() ?? ''
    return [
      {
        platform,
        text: reason === '' ? `${label} support was not detected.` : `${label} devices are unavailable on this environment: ${reason}`,
      },
    ]
  })

export const androidEmptyHint = (state: DeviceCockpitState): string | null =>
  state.service.state === 'ready' &&
  state.platforms.android.available &&
  !state.platforms.android.listIncomplete &&
  !state.devices.some(device => device.platform === 'android')
    ? "No Android virtual devices found. Create one in Android Studio's Device Manager, then refresh."
    : null

const decodeDeviceCockpitError = Schema.decodeUnknownOption(DeviceCockpitOperationError)

export const failureMessage = (error: unknown, fallback: string): string => {
  const deviceError = decodeDeviceCockpitError(error)
  if (Option.isSome(deviceError)) {
    return deviceError.value.message.trim() === '' ? fallback : deviceError.value.message
  }
  if (typeof error === 'object' && error !== null && '_tag' in error && typeof error._tag === 'string') {
    const text = explainError(error).text
    return text.trim() === '' ? fallback : text
  }
  return fallback
}
