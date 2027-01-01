import { defineOperation } from '@notrecode/kernel/operation'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'
import { LiveInputAck, LiveInputBatch } from '../../domain/device-input.ts'

export const deviceCockpitLiveInput = defineOperation({
  id: 'deviceCockpit.live.input',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Send one ordered batch of live input events for a viewer. Runs only when the person touches or types on the live screen.',
  input: LiveInputBatch,
  output: LiveInputAck,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitLiveInputOperations = [deviceCockpitLiveInput] as const
