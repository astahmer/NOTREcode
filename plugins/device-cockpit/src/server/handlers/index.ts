import type { DeviceServiceShape } from '../device-service.ts'
import type { PageHandlerEntry } from '../page-handler.ts'
import { accessibilityHandlers } from './accessibility.ts'
import { actionHandlers } from './action.ts'
import { detailHandlers } from './detail.ts'
import { eventLogHandlers } from './event-log.ts'
import { foregroundHandlers } from './foreground.ts'
import { liveInputHandlers } from './live-input.ts'
import { liveTicketHandlers } from './live-ticket.ts'
import { liveVideoHandlers } from './live-video.ts'
import { screenshotHandlers } from './screenshot.ts'
import { sessionHandlers } from './sessions.ts'
import { settingsHandlers } from './settings.ts'
import { stateHandlers } from './state.ts'
import { toolsHandlers } from './tools.ts'

export { deviceAgentHandlerEntries } from './device-agent.ts'

export const pageHandlerEntries = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  ...stateHandlers(deviceService),
  ...sessionHandlers(deviceService),
  ...detailHandlers(deviceService),
  ...actionHandlers(deviceService),
  ...screenshotHandlers(deviceService),
  ...accessibilityHandlers(deviceService),
  ...eventLogHandlers(deviceService),
  ...foregroundHandlers(deviceService),
  ...settingsHandlers(deviceService),
  ...liveTicketHandlers(deviceService),
  ...liveVideoHandlers(deviceService),
  ...liveInputHandlers(deviceService),
  ...toolsHandlers(deviceService),
]
