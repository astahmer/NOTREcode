import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitEventLogWatch } from '../contracts/operations/event-log.ts'

export const eventLogViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitEventLogWatch.id, reason: 'The Tools panel follows the iOS event log with it.' },
]
