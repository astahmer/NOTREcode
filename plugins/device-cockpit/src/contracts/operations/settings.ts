import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'
import { DeviceCockpitSettings, DeviceCockpitSettingsPatch } from '../../domain/device-settings.ts'

export const deviceCockpitSettingsRead = defineOperation({
  id: 'deviceCockpit.settings.read',
  kind: 'query',
  exposure: ['ui'],
  description: 'Read the Device Cockpit settings.',
  input: Schema.Struct({}),
  output: DeviceCockpitSettings,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitSettingsSave = defineOperation({
  id: 'deviceCockpit.settings.save',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Save a patch of Device Cockpit settings. Runs only when the person asked.',
  input: DeviceCockpitSettingsPatch,
  output: DeviceCockpitSettings,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitSettingsOperations = [deviceCockpitSettingsRead, deviceCockpitSettingsSave] as const
