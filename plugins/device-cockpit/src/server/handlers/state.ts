import { deviceCockpitServiceStatus } from '../../contracts/device-service-contract.ts'
import { deviceCockpitStateRefresh, deviceCockpitStateWatch } from '../../contracts/operations/state.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { streamEntry, unaryEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const stateHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  unaryEntry(deviceCockpitServiceStatus, () => deviceService.status),
  streamEntry(deviceCockpitStateWatch, () => deviceService.watchState),
  unaryEntry(deviceCockpitStateRefresh, () => deviceService.refresh),
]
