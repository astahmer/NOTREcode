import { defineOperation } from '@notrecode/kernel/operation'
import { DeviceDetail } from '../../domain/device-detail.ts'
import { DeviceActionRequest } from '../../domain/device-agent.ts'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'

export const deviceCockpitActionRun = defineOperation({
  id: 'deviceCockpit.action.run',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Run one typed device action and read the device detail again. Runs only when the person asked.',
  input: DeviceActionRequest,
  output: DeviceDetail,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitActionOperations = [deviceCockpitActionRun] as const
