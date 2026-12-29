import { deviceCockpitLiveTicket } from '../../contracts/operations/live-ticket.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { unaryEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const liveTicketHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  unaryEntry(deviceCockpitLiveTicket, input => deviceService.liveTicket(input)),
]
