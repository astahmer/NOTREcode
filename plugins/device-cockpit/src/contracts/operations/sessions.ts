import { defineOperation } from '@notrecode/kernel/operation'
import { CloseDeviceRequest, CloseDeviceResult, OpenDeviceRequest, ShutDownDeviceRequest, ShutDownDeviceResult } from '../../domain/device-agent.ts'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'
import { DeviceSession } from '../../domain/device-state.ts'

export const deviceCockpitOpen = defineOperation({
  id: 'deviceCockpit.open',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Open a device in a thread, starting it first when stopped.',
  input: OpenDeviceRequest,
  output: DeviceSession,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitClose = defineOperation({
  id: 'deviceCockpit.close',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Close device sessions in a thread, optionally powering the device off.',
  input: CloseDeviceRequest,
  output: CloseDeviceResult,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitShutdown = defineOperation({
  id: 'deviceCockpit.shutdown',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Power off a device and close every session using it.',
  input: ShutDownDeviceRequest,
  output: ShutDownDeviceResult,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitSessionOperations = [deviceCockpitOpen, deviceCockpitClose, deviceCockpitShutdown] as const
