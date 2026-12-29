import { defineOperation } from '@notrecode/kernel/operation'
import { DeviceDetail } from '../../domain/device-detail.ts'
import { DeviceTargetRequest } from '../../domain/device-agent.ts'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'

export const deviceCockpitDetailRead = defineOperation({
  id: 'deviceCockpit.detail.read',
  kind: 'query',
  exposure: ['ui'],
  description: 'Read the settings detail of an open device.',
  input: DeviceTargetRequest,
  output: DeviceDetail,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitDetailOperations = [deviceCockpitDetailRead] as const
