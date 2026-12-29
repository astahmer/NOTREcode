import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitAccessibilityRead } from '../contracts/operations/accessibility.ts'

export const accessibilityViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitAccessibilityRead.id, reason: 'The Device panel draws accessibility element frames with it.' },
]
