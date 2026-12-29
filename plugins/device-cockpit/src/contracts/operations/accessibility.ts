import { defineOperation } from '@notrecode/kernel/operation'
import { DeviceTargetRequest } from '../../domain/device-agent.ts'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'
import { AccessibilitySnapshot } from '../../domain/device-info.ts'

export const deviceCockpitAccessibilityRead = defineOperation({
  id: 'deviceCockpit.accessibility.read',
  kind: 'query',
  exposure: ['ui'],
  description: 'Read the accessibility elements of an open device.',
  input: DeviceTargetRequest,
  output: AccessibilitySnapshot,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitAccessibilityOperations = [deviceCockpitAccessibilityRead] as const
