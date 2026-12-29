import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'

export const deviceCockpitLiveVideo = defineOperation({
  id: 'deviceCockpit.live.video',
  kind: 'stream',
  exposure: ['ui'],
  description: 'The framed live video of a device, read with a live ticket.',
  input: Schema.Struct({ ticket: Schema.NonEmptyString }),
  output: Schema.Uint8Array,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitLiveVideoOperations = [deviceCockpitLiveVideo] as const
