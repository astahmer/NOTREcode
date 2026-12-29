import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema, Stream } from 'effect'
import type { Stream as EffectStream } from 'effect'
import { deviceCockpitSettingsRead, deviceCockpitSettingsSave } from '../../contracts/operations/settings.ts'
import { deviceCockpitStateRefresh, deviceCockpitStateWatch } from '../../contracts/operations/state.ts'
import { deviceCockpitToolsCancel, deviceCockpitToolsInstall, deviceCockpitToolsPlan } from '../../contracts/operations/tools.ts'
import type { DeviceCockpitSettingsPatch } from '../../domain/device-settings.ts'
import type { DeviceCockpitState } from '../../domain/device-state.ts'
import type { DeviceToolFailureCode, DeviceToolName } from '../../domain/device-tools.ts'
import { DeviceToolFailureCode as DeviceToolFailureCodeSchema, DeviceToolFailureCodeValues, deviceToolFailure } from '../../domain/device-tools.ts'

export class DeviceSetupUnreadable extends Schema.TaggedError<DeviceSetupUnreadable, { readonly brand: unique symbol }>()('DeviceSetupUnreadable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class DeviceToolSetupFailed extends Schema.TaggedError<DeviceToolSetupFailed, { readonly brand: unique symbol }>()('DeviceToolSetupFailed', {
  tool: Schema.Literals(['hub', 'agent', 'androidPhoneHelper']),
  code: DeviceToolFailureCodeSchema,
  message: Schema.String,
  hint: Schema.String,
}) {}

const unreadable = (error: unknown): DeviceSetupUnreadable =>
  new DeviceSetupUnreadable({ message: explainError(error).text, hint: 'Check that the server is running, then press Retry.' })

const isFailureCode = (value: unknown): value is DeviceToolFailureCode =>
  typeof value === 'string' &&
  // SAFETY: DeviceToolFailureCodeValues is the schema's tuple of every code; widened to strings only to test membership.
  (DeviceToolFailureCodeValues as ReadonlyArray<string>).includes(value)

const toolFailure = (tool: DeviceToolName, error: unknown): DeviceToolSetupFailed => {
  if (typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'DeviceToolInstallFailed') {
    const code = 'code' in error ? error.code : undefined
    const message = 'message' in error ? error.message : undefined
    const hint = 'hint' in error ? error.hint : undefined
    if (isFailureCode(code) && typeof message === 'string' && typeof hint === 'string') {
      return new DeviceToolSetupFailed({ tool, code, message, hint })
    }
  }
  const fallback = deviceToolFailure(tool, 'other')
  return new DeviceToolSetupFailed({ tool, code: 'other', message: explainError(error).text, hint: fallback.hint })
}

export const readDeviceSetupSettings = Effect.fn('device setup settings read')(function* () {
  const client = yield* KernelClient
  return yield* client.invoke(deviceCockpitSettingsRead, {}).pipe(Effect.mapError(unreadable))
})

export const saveDeviceSetupSettings = Effect.fn('device setup settings save')(function* (patch: DeviceCockpitSettingsPatch) {
  const client = yield* KernelClient
  return yield* client.invoke(deviceCockpitSettingsSave, patch).pipe(Effect.mapError(unreadable))
})

export const readDeviceToolPlan = Effect.fn('device tool plan read')(function* () {
  const client = yield* KernelClient
  return yield* client.invoke(deviceCockpitToolsPlan, {}).pipe(Effect.mapError(unreadable))
})

export const installDeviceTool = Effect.fn('device tool install')(function* (tool: DeviceToolName) {
  const client = yield* KernelClient
  return yield* client.invoke(deviceCockpitToolsInstall, { tool, confirm: true }).pipe(Effect.mapError(error => toolFailure(tool, error)))
})

export const cancelDeviceTool = Effect.fn('device tool cancel')(function* (tool: DeviceToolName) {
  const client = yield* KernelClient
  return yield* client.invoke(deviceCockpitToolsCancel, { tool }).pipe(Effect.mapError(unreadable))
})

export const refreshDeviceSetupState = Effect.fn('device setup state refresh')(function* () {
  const client = yield* KernelClient
  return yield* client.invoke(deviceCockpitStateRefresh, {}).pipe(Effect.mapError(unreadable))
})

const failedStateStream = (message: string): Effect.Effect<EffectStream.Stream<DeviceCockpitState, DeviceSetupUnreadable>, DeviceSetupUnreadable> =>
  Effect.fail(new DeviceSetupUnreadable({ message, hint: 'Check that the server is running, then press Retry.' }))

export const deviceSetupStateChanges = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient

    return client.stream(deviceCockpitStateWatch, {}).pipe(Stream.catch(error => Stream.unwrap(failedStateStream(unreadable(error).message))))
  }),
)
