import { deviceCockpitLiveVideo } from '../../contracts/operations/live-video.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { serviceStreamEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const liveVideoHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  serviceStreamEntry(deviceCockpitLiveVideo, input => deviceService.liveVideo(input.ticket)),
]
