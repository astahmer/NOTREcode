import { deviceCockpitForegroundWatch } from '../../contracts/operations/foreground.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { streamEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const foregroundHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  streamEntry(deviceCockpitForegroundWatch, input => deviceService.foregroundApp(input)),
]
