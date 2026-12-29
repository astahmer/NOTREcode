import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitForegroundWatch } from '../contracts/operations/foreground.ts'

export const foregroundViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitForegroundWatch.id, reason: 'The Tools panel follows the foreground app with it.' },
]
