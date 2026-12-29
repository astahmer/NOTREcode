import { Command, UiSchema } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { DeviceCockpitSettings, DeviceCockpitSettingsPatch } from '../../domain/device-settings.ts'
import { DeviceCockpitState } from '../../domain/device-state.ts'
import { DeviceToolName, DeviceToolPlan } from '../../domain/device-tools.ts'
import { readDeviceProjects, readDeviceSettings, readDeviceToolsPlan, saveDeviceSettings } from '../queries/device-settings.ts'
import { DeviceProject } from './device-settings-model.ts'

export const DeviceSettingsMessage = UiSchema.TaggedEnum({
  SectionLoaded: { settings: DeviceCockpitSettings, tools: Schema.NullOr(DeviceToolPlan), projects: Schema.Array(DeviceProject) },
  LoadFailed: { message: Schema.String },
  SettingsRead: { settings: DeviceCockpitSettings },
  SettingsReadFailed: { message: Schema.String },
  SettingsSaved: { settings: DeviceCockpitSettings },
  SettingsSaveFailed: { message: Schema.String },
  StateWatched: { state: DeviceCockpitState },
  StateStreamFailed: { message: Schema.String },
  ReconnectWatch: {},
  ToggledUseDevices: {},
  ToggledAgentAccess: {},
  ToggledAutoShowFloating: {},
  ResetAutoShowFloating: {},
  ToggledProjectAccess: { project: Schema.String },
  ResetProjectAccess: { project: Schema.String },
  ClickedToolDetails: { tool: DeviceToolName },
  ClickedRetry: {},
})
export type DeviceSettingsMessage = typeof DeviceSettingsMessage.Type

export class LoadDeviceSettings extends Command.Service<LoadDeviceSettings>()('device-settings/LoadDeviceSettings', {
  args: {},
  success: DeviceSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const settings = yield* readDeviceSettings().pipe(Effect.provideService(KernelClient, client))
          const tools = yield* readDeviceToolsPlan().pipe(
            Effect.provideService(KernelClient, client),
            Effect.orElseSucceed(() => null),
          )
          const projects = yield* readDeviceProjects().pipe(
            Effect.provideService(KernelClient, client),
            Effect.orElseSucceed(() => []),
          )

          return DeviceSettingsMessage.SectionLoaded({ settings, tools, projects })
        }).pipe(
          Effect.catch(error => Effect.succeed(DeviceSettingsMessage.LoadFailed({ message: error instanceof Error ? error.message : describeError(error) }))),
        )
    }),
  )
}

export class ReadDeviceSettings extends Command.Service<ReadDeviceSettings>()('device-settings/ReadDeviceSettings', {
  args: {},
  success: DeviceSettingsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        readDeviceSettings().pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: settings => DeviceSettingsMessage.SettingsRead({ settings }),
            onFailure: error => DeviceSettingsMessage.SettingsReadFailed({ message: error.message }),
          }),
        )
    }),
  )
}

export class SaveDeviceSettings extends Command.Service<SaveDeviceSettings>()('device-settings/SaveDeviceSettings', {
  args: { patch: DeviceCockpitSettingsPatch },
  success: DeviceSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ patch }: { readonly patch: DeviceCockpitSettingsPatch }) =>
        saveDeviceSettings(patch).pipe(
          Effect.provideService(KernelClient, client),
          Effect.match({
            onSuccess: settings => DeviceSettingsMessage.SettingsSaved({ settings }),
            onFailure: error => DeviceSettingsMessage.SettingsSaveFailed({ message: error.message }),
          }),
        )
    }),
  )
}
