import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { DeviceTargetRequest } from '../../domain/device-agent.ts'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'

export const deviceCockpitScreenshot = defineOperation({
  id: 'deviceCockpit.screenshot',
  kind: 'query',
  exposure: ['ui'],
  description: 'Capture a PNG screenshot of an open device.',
  input: DeviceTargetRequest,
  output: Schema.Uint8Array,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitScreenshotOperations = [deviceCockpitScreenshot] as const
