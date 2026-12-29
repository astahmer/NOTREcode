import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitDetailRead } from '../contracts/operations/detail.ts'

export const detailViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitDetailRead.id, reason: 'The Tools panel reads device detail with it.' },
]
