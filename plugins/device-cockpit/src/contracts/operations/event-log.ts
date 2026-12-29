import { defineOperation } from '@notrecode/kernel/operation'
import { DeviceTargetRequest } from '../../domain/device-agent.ts'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'
import { DeviceEventLog } from '../../domain/device-info.ts'

export const deviceCockpitEventLogWatch = defineOperation({
  id: 'deviceCockpit.eventLog.watch',
  kind: 'subscription',
  exposure: ['ui'],
  onGenerationChange: 'restart',
  description: 'The newest 100 iOS device events, then again after changes.',
  input: DeviceTargetRequest,
  output: DeviceEventLog,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitEventLogOperations = [deviceCockpitEventLogWatch] as const
