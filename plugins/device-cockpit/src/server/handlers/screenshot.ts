import { deviceCockpitScreenshot } from '../../contracts/operations/screenshot.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { unaryEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const screenshotHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  unaryEntry(deviceCockpitScreenshot, input => deviceService.screenshot(input)),
]
