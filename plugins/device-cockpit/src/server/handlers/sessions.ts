import { deviceCockpitClose, deviceCockpitOpen, deviceCockpitShutdown } from '../../contracts/operations/sessions.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { unaryEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const sessionHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  unaryEntry(deviceCockpitOpen, input => deviceService.open({ ...input, openedBy: 'person' })),
  unaryEntry(deviceCockpitClose, input => deviceService.close(input)),
  unaryEntry(deviceCockpitShutdown, input => deviceService.shutDown(input)),
]
