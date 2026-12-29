import { defineOperation } from '@notrecode/kernel/operation'
import { DeviceTargetRequest } from '../../domain/device-agent.ts'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'
import { DeviceForegroundApp } from '../../domain/device-info.ts'

export const deviceCockpitForegroundWatch = defineOperation({
  id: 'deviceCockpit.foreground.watch',
  kind: 'subscription',
  exposure: ['ui'],
  onGenerationChange: 'restart',
  description: 'The foreground app of an open device, then again after changes.',
  input: DeviceTargetRequest,
  output: DeviceForegroundApp,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitForegroundOperations = [deviceCockpitForegroundWatch] as const
