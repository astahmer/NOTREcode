import { deviceCockpitLiveInput } from '../../contracts/operations/live-input.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { unaryEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const liveInputHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  unaryEntry(deviceCockpitLiveInput, input => deviceService.liveInput(input)),
]
