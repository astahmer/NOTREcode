import { deviceCockpitEventLogWatch } from '../../contracts/operations/event-log.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { streamEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const eventLogHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  streamEntry(deviceCockpitEventLogWatch, input => deviceService.eventLog(input)),
]
