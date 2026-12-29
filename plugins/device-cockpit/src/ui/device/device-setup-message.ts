import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { DeviceCockpitSettings, DeviceCockpitSettingsPatch } from '../../domain/device-settings.ts'
import { DeviceCockpitState } from '../../domain/device-state.ts'
import { DeviceToolFailureCode, DeviceToolName, DeviceToolPlan } from '../../domain/device-tools.ts'
import { SetupStep } from '../../domain/device-setup.ts'
import { DeviceSetupUnreadable } from '../queries/device-setup.ts'

export const SetupSaveIntent = Schema.Literals(['useDevices', 'agentAccess', 'done'])
export type SetupSaveIntent = typeof SetupSaveIntent.Type

export const DeviceToolFailureRecord = Schema.Struct({
  tool: DeviceToolName,
  code: DeviceToolFailureCode,
  message: Schema.String,
  hint: Schema.String,
})
export type DeviceToolFailureRecord = typeof DeviceToolFailureRecord.Type

export const SetupRetrySave = Schema.Struct({
  patch: DeviceCockpitSettingsPatch,
  intent: SetupSaveIntent,
})
export type SetupRetrySave = typeof SetupRetrySave.Type

export const DeviceSetupMessage = UiSchema.TaggedEnum({
  SucceededReadSettings: { settings: DeviceCockpitSettings },
  FailedReadSettings: { failure: DeviceSetupUnreadable },
  SucceededReadPlan: { plan: DeviceToolPlan },
  FailedReadPlan: { failure: DeviceSetupUnreadable },
  ReceivedState: { state: DeviceCockpitState },
  StateStreamFailed: { message: Schema.String },
  StateReconnectWatch: {},
  PressedRetrySettings: {},
  PressedRetryPlan: {},
  PressedRetryStateWatch: {},
  PressedClose: {},
  PressedToggleHub: {},
  PressedToggleAgent: {},
  PressedInstallTool: { tool: DeviceToolName },
  PressedCancelTool: { tool: DeviceToolName },
  SucceededSavedSettings: { settings: DeviceCockpitSettings, intent: SetupSaveIntent },
  FailedSavedSettings: { intent: SetupSaveIntent, message: Schema.String },
  PressedRetrySave: {},
  ToolInstalled: { tool: DeviceToolName, alreadyInstalled: Schema.Boolean },
  ToolInstallFailed: {
    tool: DeviceToolName,
    code: DeviceToolFailureCode,
    message: Schema.String,
    hint: Schema.String,
  },
  ToolCancelFinished: { tool: DeviceToolName, cancelled: Schema.Boolean },
  ToolCancelFailed: { tool: DeviceToolName, message: Schema.String },
  RefreshedState: { state: DeviceCockpitState },
  RefreshFailed: { message: Schema.String },
  PressedCheckAgain: {},
  PressedRetryRefresh: {},
  PressedContinue: {},
  PressedBack: {},
  PressedStep: { step: SetupStep },
  PressedDone: {},
})
export type DeviceSetupMessage = typeof DeviceSetupMessage.Type
