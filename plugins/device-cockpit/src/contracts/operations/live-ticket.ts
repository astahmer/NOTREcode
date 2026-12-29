import { defineOperation } from '@notrecode/kernel/operation'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'
import { LiveTicket, LiveTicketRequest } from '../../domain/device-live.ts'

export const deviceCockpitLiveTicket = defineOperation({
  id: 'deviceCockpit.live.ticket',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Ask for a short-lived live video ticket bound to a thread and device.',
  input: LiveTicketRequest,
  output: LiveTicket,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitLiveTicketOperations = [deviceCockpitLiveTicket] as const
