import { deviceCockpitAccessibilityOperations } from './operations/accessibility.ts'
import { deviceCockpitActionOperations } from './operations/action.ts'
import { deviceCockpitDetailOperations } from './operations/detail.ts'
import { deviceCockpitEventLogOperations } from './operations/event-log.ts'
import { deviceCockpitForegroundOperations } from './operations/foreground.ts'
import { deviceCockpitLiveInputOperations } from './operations/live-input.ts'
import { deviceCockpitLiveTicketOperations } from './operations/live-ticket.ts'
import { deviceCockpitLiveVideoOperations } from './operations/live-video.ts'
import { deviceCockpitScreenshotOperations } from './operations/screenshot.ts'
import { deviceCockpitSessionOperations } from './operations/sessions.ts'
import { deviceCockpitSettingsOperations } from './operations/settings.ts'
import { deviceCockpitStateOperations } from './operations/state.ts'
import { deviceCockpitToolsOperations } from './operations/tools.ts'

export const deviceCockpitOperations = [
  ...deviceCockpitStateOperations,
  ...deviceCockpitSessionOperations,
  ...deviceCockpitDetailOperations,
  ...deviceCockpitActionOperations,
  ...deviceCockpitScreenshotOperations,
  ...deviceCockpitAccessibilityOperations,
  ...deviceCockpitEventLogOperations,
  ...deviceCockpitForegroundOperations,
  ...deviceCockpitSettingsOperations,
  ...deviceCockpitLiveTicketOperations,
  ...deviceCockpitLiveVideoOperations,
  ...deviceCockpitLiveInputOperations,
  ...deviceCockpitToolsOperations,
] as const
