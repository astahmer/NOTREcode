import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import {
  CloseDeviceResult,
  DeviceAgentCloseInput,
  DeviceListResult,
  DeviceOpenInput,
  DeviceOpenResult,
  DeviceScreenshotResult,
} from '../domain/device-agent.ts'
import { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import { DeviceId } from '../domain/device-values.ts'

export const deviceList = defineOperation({
  id: 'device.list',
  kind: 'query',
  description: 'List the simulators and emulators here and what is open in this thread.',
  input: Schema.Struct({}),
  output: DeviceListResult,
  error: DeviceCockpitOperationError,
})

export const deviceOpen = defineOperation({
  id: 'device.open',
  kind: 'mutation',
  asksAs: 'opens a device this agent can then tap and type on',
  description: 'Open a device for this thread, returning it, the guide and the bound command. Runs only when the person or an agent asked.',
  input: DeviceOpenInput,
  output: DeviceOpenResult,
  error: DeviceCockpitOperationError,
})

export const deviceScreenshot = defineOperation({
  id: 'device.screenshot',
  kind: 'query',
  description:
    'Take a PNG screenshot. The answer is a file: open `path` with your image tool, or without one call `artifacts.get` with `{ id }` (`uri` after `artifact:`).',
  input: Schema.Struct({ deviceId: Schema.optionalKey(DeviceId) }),
  output: DeviceScreenshotResult,
  error: DeviceCockpitOperationError,
})

export const deviceClose = defineOperation({
  id: 'device.close',
  kind: 'mutation',
  asksAs: { does: 'powers a device off', onlyWith: ['shutdown'] },
  description: 'Remove a device from this thread’s panel, optionally powering it off. Runs only when the person or an agent asked.',
  input: DeviceAgentCloseInput,
  output: CloseDeviceResult,
  error: DeviceCockpitOperationError,
})

export const deviceAgentOperations = [deviceList, deviceOpen, deviceScreenshot, deviceClose] as const
