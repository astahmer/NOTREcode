import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitLiveTicket } from '../contracts/operations/live-ticket.ts'

export const liveTicketViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitLiveTicket.id, reason: 'The live screen asks for a ticket with it.' },
]
