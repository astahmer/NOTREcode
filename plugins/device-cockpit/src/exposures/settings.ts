import type { ViewExposure } from '@notrecode/runtime-contracts/exposure'
import { deviceCockpitSettingsRead, deviceCockpitSettingsSave } from '../contracts/operations/settings.ts'

export const settingsViewExposures: ReadonlyArray<ViewExposure> = [
  { _tag: 'View', operation: deviceCockpitSettingsRead.id, reason: 'The setup and settings screens read Device Cockpit settings with it.' },
  { _tag: 'View', operation: deviceCockpitSettingsSave.id, reason: 'The setup and settings screens save Device Cockpit settings with it.' },
]
