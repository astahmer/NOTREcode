import { defaultDeviceCockpitSettings } from '../../../../src/domain/device-settings.ts'
import type { DeviceCockpitSettings } from '../../../../src/domain/device-settings.ts'
import { initialDeviceCockpitState } from '../../../../src/domain/device-state.ts'
import type { DeviceCockpitState } from '../../../../src/domain/device-state.ts'
import type { DeviceToolName, DeviceToolPlan, DeviceToolProgress } from '../../../../src/domain/device-tools.ts'
import { missingDeviceToolProgresses } from '../../../../src/domain/device-tools.ts'
import { asDeviceId } from '../../../../src/domain/device-values.ts'

export const setupPlan: DeviceToolPlan = {
  tools: [
    {
      name: 'hub',
      version: '0.26.1',
      source: 'https://example.test/expo-device-hub-0.26.1.tgz',
      sizeBytes: 39_185_346,
      destination: '/tmp/fake-data/tools/expo-device-hub-0.26.1',
      installed: false,
    },
    {
      name: 'agent',
      version: '0.22.0',
      source: 'https://example.test/agent-device-0.22.0.tgz',
      sizeBytes: 5_428_822,
      destination: '/tmp/fake-data/tools/agent-device-0.22.0',
      installed: false,
    },
    {
      name: 'androidPhoneHelper',
      version: '4.0',
      source: 'https://example.test/scrcpy-server-v4.0',
      sizeBytes: 732_226,
      destination: '/tmp/fake-data/tools/hub/vendor',
      installed: false,
    },
  ],
}

export const setupProps = { threadId: 'thread-1', state: initialDeviceCockpitState() }

export const setupReadyState = (overrides: Partial<DeviceCockpitState> = {}): DeviceCockpitState => ({
  ...initialDeviceCockpitState(),
  revision: 2,
  service: { state: 'ready', detail: null },
  platforms: {
    ios: { available: true, reason: null, listIncomplete: false },
    android: { available: true, reason: null, listIncomplete: false },
  },
  devices: [
    { id: asDeviceId('fake-ios-phone'), platform: 'ios', name: 'Fake iPhone 17', version: 'Fake iOS 1.0', booted: true, physical: false },
    { id: asDeviceId('FAKE-ANDROID-PHONE-01'), platform: 'android', name: 'Fake Android Phone', version: 'Fake Android 1.0', booted: true, physical: true },
  ],
  tools: { ...missingDeviceToolProgresses, hub: { _tag: 'installed' } },
  ...overrides,
})

export const setupStateWithTool = (
  tool: DeviceToolName,
  progress: DeviceToolProgress,
  base: DeviceCockpitState = initialDeviceCockpitState(),
): DeviceCockpitState => ({
  ...base,
  tools: { ...base.tools, [tool]: progress },
})

export const setupSettings = (patch: Partial<DeviceCockpitSettings> = {}): DeviceCockpitSettings => ({
  ...defaultDeviceCockpitSettings,
  ...patch,
})
