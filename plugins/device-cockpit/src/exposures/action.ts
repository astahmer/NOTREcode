import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitActionRun } from '../contracts/operations/action.ts'

export const actionViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitActionRun.id, reason: 'The Device panel runs typed device actions with it.' },
]
