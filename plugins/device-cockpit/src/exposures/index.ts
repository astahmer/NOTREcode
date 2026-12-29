import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { accessibilityViewExposures } from './accessibility.ts'
import { actionViewExposures } from './action.ts'
import { detailViewExposures } from './detail.ts'
import { eventLogViewExposures } from './event-log.ts'
import { foregroundViewExposures } from './foreground.ts'
import { liveInputViewExposures } from './live-input.ts'
import { liveTicketViewExposures } from './live-ticket.ts'
import { liveVideoViewExposures } from './live-video.ts'
import { screenshotViewExposures } from './screenshot.ts'
import { sessionViewExposures } from './sessions.ts'
import { settingsViewExposures } from './settings.ts'
import { stateViewExposures } from './state.ts'
import { toolsViewExposures } from './tools.ts'

export const deviceCockpitViewExposures: ReadonlyArray<ViewExposure> = [
  ...stateViewExposures,
  ...sessionViewExposures,
  ...detailViewExposures,
  ...actionViewExposures,
  ...screenshotViewExposures,
  ...accessibilityViewExposures,
  ...eventLogViewExposures,
  ...foregroundViewExposures,
  ...settingsViewExposures,
  ...liveTicketViewExposures,
  ...liveVideoViewExposures,
  ...liveInputViewExposures,
  ...toolsViewExposures,
]
