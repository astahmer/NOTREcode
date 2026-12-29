import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitLiveVideo } from '../contracts/operations/live-video.ts'

export const liveVideoViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitLiveVideo.id, reason: 'The live screen reads the framed device video from the plugin HTTP stream.' },
]
