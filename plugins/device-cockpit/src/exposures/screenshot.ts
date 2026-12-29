import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitScreenshot } from '../contracts/operations/screenshot.ts'

export const screenshotViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitScreenshot.id, reason: 'The Device panel saves a screenshot with it.' },
]
