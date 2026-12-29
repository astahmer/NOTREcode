import { deviceCockpitActionRun } from '../../contracts/operations/action.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { unaryEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const actionHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  unaryEntry(deviceCockpitActionRun, input => deviceService.action(input)),
]
