import { deviceCockpitAccessibilityRead } from '../../contracts/operations/accessibility.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { unaryEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const accessibilityHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  unaryEntry(deviceCockpitAccessibilityRead, input => deviceService.accessibility(input)),
]
