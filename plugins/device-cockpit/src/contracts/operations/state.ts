import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'
import { DeviceCockpitState } from '../../domain/device-state.ts'
import { deviceCockpitServiceStatus } from '../device-service-contract.ts'

export const deviceCockpitStateWatch = defineOperation({
  id: 'deviceCockpit.state.watch',
  kind: 'subscription',
  exposure: ['ui'],
  onGenerationChange: 'restart',
  description: 'The device state now, then again after every change.',
  input: Schema.Struct({}),
  output: DeviceCockpitState,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitStateRefresh = defineOperation({
  id: 'deviceCockpit.state.refresh',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'List devices again and refresh the service state. Runs only when the person opens or refreshes the device screens.',
  input: Schema.Struct({}),
  output: DeviceCockpitState,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitStateOperations = [deviceCockpitServiceStatus, deviceCockpitStateWatch, deviceCockpitStateRefresh] as const
