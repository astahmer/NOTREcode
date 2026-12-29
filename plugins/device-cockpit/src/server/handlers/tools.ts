import { deviceCockpitToolsCancel, deviceCockpitToolsInstall, deviceCockpitToolsPlan } from '../../contracts/operations/tools.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { unaryEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const toolsHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  unaryEntry(deviceCockpitToolsPlan, () => deviceService.tools.plan),
  unaryEntry(deviceCockpitToolsInstall, input => deviceService.tools.install(input.tool)),
  unaryEntry(deviceCockpitToolsCancel, input => deviceService.tools.cancel(input.tool)),
]
