import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitStateRefresh, deviceCockpitStateWatch } from '../contracts/operations/state.ts'
import { deviceCockpitServiceStatus } from '../contracts/device-service-contract.ts'

export const stateViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitServiceStatus.id, reason: 'The Device panel reads the device service status with it.' },
  { _tag: 'View', operation: deviceCockpitStateWatch.id, reason: 'The Device panel follows the device state with it.' },
  { _tag: 'View', operation: deviceCockpitStateRefresh.id, reason: 'The Device panel refreshes the device list with it.' },
]
