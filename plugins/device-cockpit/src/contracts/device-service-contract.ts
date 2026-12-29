import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import { DeviceServiceStatus } from '../domain/device-service.ts'

export const deviceCockpitServiceStatus = defineOperation({
  id: 'deviceCockpit.service.status',
  kind: 'query',
  exposure: ['ui'],
  description: 'Whether the device service is available and what it is doing. Read-only.',
  input: Schema.Struct({}),
  output: DeviceServiceStatus,
  error: DeviceCockpitOperationError,
})
