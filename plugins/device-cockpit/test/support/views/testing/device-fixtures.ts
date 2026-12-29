import { buildDevicePanelParams } from '../../../../src/contracts/device-cockpit-panels.ts'
import type { DevicePanelTarget } from '../../../../src/contracts/device-cockpit-panels.ts'
import type { DeviceCockpitState, DeviceSession } from '../../../../src/domain/device-state.ts'
import { missingDeviceToolProgresses } from '../../../../src/domain/device-tools.ts'
import type { Device } from '../../../../src/domain/device-values.ts'
import { asDeviceId } from '../../../../src/domain/device-values.ts'

export const iosPhone = asDeviceId('fake-ios-phone')
export const iosTablet = asDeviceId('fake-ios-tablet')
const iosDuo = asDeviceId('fake-ios-duo')
export const androidAvd = asDeviceId('Fake Pixel AVD')
export const androidSerial = asDeviceId('emulator-5554')
export const androidPhone = asDeviceId('FAKE-ANDROID-PHONE-01')

const fakeDevices: ReadonlyArray<Device> = [
  { id: iosPhone, platform: 'ios', name: 'Fake iPhone 17', version: 'Fake iOS 1.0', booted: true, physical: false },
  { id: iosTablet, platform: 'ios', name: 'Fake iPad mini', version: 'Fake iOS 1.0', booted: false, physical: false },
  { id: iosDuo, platform: 'ios', name: 'Fake iPhone Duo', version: 'Fake iOS 1.0', booted: false, physical: false },
  { id: androidAvd, platform: 'android', name: 'Fake Pixel AVD', version: 'Fake Android 1.0', booted: false, physical: false },
  { id: androidPhone, platform: 'android', name: 'Fake Android Phone', version: 'Fake Android 1.0', booted: true, physical: true },
]

const availablePlatforms: DeviceCockpitState['platforms'] = {
  ios: { available: true, reason: null, listIncomplete: false },
  android: { available: true, reason: null, listIncomplete: false },
}

export const readyState = (over: Partial<DeviceCockpitState> = {}): DeviceCockpitState => ({
  revision: 1,
  service: { state: 'ready', detail: null },
  platforms: availablePlatforms,
  devices: fakeDevices,
  starting: [],
  sessions: [],
  tools: missingDeviceToolProgresses,
  ...over,
})

export const sessionOf = (over: Partial<DeviceSession> & Pick<DeviceSession, 'threadId' | 'deviceId' | 'platform'>): DeviceSession => ({
  openedAt: 10,
  openedBy: 'person',
  ...over,
})

const panelParamsRecord = (target: DevicePanelTarget) => {
  const params = buildDevicePanelParams(target)
  return {
    threadId: params.threadId,
    panelKey: params.panelKey,
    ...(params.platform === undefined ? null : { platform: params.platform }),
    ...(params.deviceId === undefined ? null : { deviceId: params.deviceId }),
  }
}

export const targetParams = (threadId: string, platform: 'ios' | 'android', deviceId: string): Record<string, string> =>
  panelParamsRecord({ threadId, platform, deviceId })

export const pickerParams = (threadId: string): Record<string, string> => panelParamsRecord({ threadId })
