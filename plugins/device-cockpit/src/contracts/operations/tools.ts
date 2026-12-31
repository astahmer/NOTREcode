import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { DeviceCockpitOperationError } from '../../domain/device-errors.ts'
import { DeviceToolCancelResult, DeviceToolInstallResult, DeviceToolName, DeviceToolPlan } from '../../domain/device-tools.ts'

export const deviceCockpitToolsPlan = defineOperation({
  id: 'deviceCockpit.tools.plan',
  kind: 'query',
  exposure: ['ui'],
  description: 'The tools Device Cockpit can install, with versions, sources, sizes and destinations.',
  input: Schema.Struct({}),
  output: DeviceToolPlan,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitToolsInstall = defineOperation({
  id: 'deviceCockpit.tools.install',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Install one outside tool. Runs only when the person confirms with true.',
  input: Schema.Struct({ tool: DeviceToolName, confirm: Schema.Literal(true) }),
  output: DeviceToolInstallResult,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitToolsCancel = defineOperation({
  id: 'deviceCockpit.tools.cancel',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Stop an install of an outside program that is in progress. Runs only when the person asked.',
  input: Schema.Struct({ tool: DeviceToolName }),
  output: DeviceToolCancelResult,
  error: DeviceCockpitOperationError,
})

export const deviceCockpitToolsOperations = [deviceCockpitToolsPlan, deviceCockpitToolsInstall, deviceCockpitToolsCancel] as const
