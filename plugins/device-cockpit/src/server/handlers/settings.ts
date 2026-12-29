import { deviceCockpitSettingsRead, deviceCockpitSettingsSave } from '../../contracts/operations/settings.ts'
import type { DeviceServiceShape } from '../device-service.ts'
import { unaryEntry } from '../page-handler.ts'
import type { PageHandlerEntry } from '../page-handler.ts'

export const settingsHandlers = (deviceService: DeviceServiceShape): ReadonlyArray<PageHandlerEntry> => [
  unaryEntry(deviceCockpitSettingsRead, () => deviceService.readSettings),
  unaryEntry(deviceCockpitSettingsSave, input => deviceService.saveSettings(input)),
]
