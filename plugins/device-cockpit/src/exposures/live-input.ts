import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitLiveInput } from '../contracts/operations/live-input.ts'

export const liveInputViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitLiveInput.id, reason: 'The live screen sends pointer, key, text and button input with it.' },
]
