/* oxlint-disable antislop/no-export-bag -- the operation error classes and their constructors form one error seam that the contracts, server, UI and tests share; a namespace class would break the Schema.TaggedError classes. */
import { Effect, Schema } from 'effect'
import { DeviceToolFailureCode } from './device-tools.ts'

export class DeviceCockpitPersonOnly extends Schema.TaggedError<DeviceCockpitPersonOnly, { readonly brand: unique symbol }>()('DeviceCockpitPersonOnly', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Use the Device panel yourself; agents can use the device tools when Agents can use devices is on in Device settings.'),
    ),
  ),
}) {}

class DevicesOff extends Schema.TaggedError<DevicesOff, { readonly brand: unique symbol }>()('DevicesOff', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Turn on Use devices in Device settings, then try again.'))),
}) {}

export class AgentAccessOff extends Schema.TaggedError<AgentAccessOff, { readonly brand: unique symbol }>()('AgentAccessOff', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Ask the person to turn on Agents can use devices in Device settings.'))),
}) {}

export class DeviceNotOpen extends Schema.TaggedError<DeviceNotOpen, { readonly brand: unique symbol }>()('DeviceNotOpen', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Open a device in the Device panel, then try again.'))),
}) {}

class DeviceChoiceNeeded extends Schema.TaggedError<DeviceChoiceNeeded, { readonly brand: unique symbol }>()('DeviceChoiceNeeded', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Choose iOS or Android, or pick a device id, then try again.'))),
}) {}

export class DeviceNotFound extends Schema.TaggedError<DeviceNotFound, { readonly brand: unique symbol }>()('DeviceNotFound', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Refresh the device list, then try again.'))),
}) {}

export class DevicePlatformUnavailable extends Schema.TaggedError<DevicePlatformUnavailable, { readonly brand: unique symbol }>()('DevicePlatformUnavailable', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Check the platform setup in Device settings, then refresh the device list.'))),
}) {}

export class DeviceBootFailed extends Schema.TaggedError<DeviceBootFailed, { readonly brand: unique symbol }>()('DeviceBootFailed', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Check the simulator or emulator in the Device panel, then try opening it again.'))),
}) {}

export class DeviceActionUnavailable extends Schema.TaggedError<DeviceActionUnavailable, { readonly brand: unique symbol }>()('DeviceActionUnavailable', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Use an action the device supports, or pick another device in the Device panel.'))),
}) {}

export class DeviceOperationFailed extends Schema.TaggedError<DeviceOperationFailed, { readonly brand: unique symbol }>()('DeviceOperationFailed', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Check the device connection in the Device panel, then try again.'))),
  cause: Schema.optionalKey(Schema.String),
}) {}

export class DeviceInputInvalid extends Schema.TaggedError<DeviceInputInvalid, { readonly brand: unique symbol }>()('DeviceInputInvalid', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Send input that matches the operation’s input fields, then try again.'))),
}) {}

export class LiveTicketRefused extends Schema.TaggedError<LiveTicketRefused, { readonly brand: unique symbol }>()('LiveTicketRefused', {
  reason: Schema.Literals(['unknown', 'expired', 'not-open', 'ended', 'used']),
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Reconnect the live view in the Device panel to get a new ticket.'))),
}) {}

export class LiveInputRefused extends Schema.TaggedError<LiveInputRefused, { readonly brand: unique symbol }>()('LiveInputRefused', {
  reason: Schema.Literals(['unknown-viewer', 'viewer-ended', 'expired', 'stale-batch', 'session-gone']),
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Reconnect the live view in the Device panel, then send input again.'))),
}) {}

export class DeviceToolInstallFailed extends Schema.TaggedError<DeviceToolInstallFailed, { readonly brand: unique symbol }>()('DeviceToolInstallFailed', {
  tool: Schema.String,
  code: DeviceToolFailureCode,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class LiveFrameTooLarge extends Schema.TaggedError<LiveFrameTooLarge, { readonly brand: unique symbol }>()('LiveFrameTooLarge', {
  length: Schema.Int,
  limit: Schema.Int,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Reconnect the live view in the Device panel; the stream sent a frame larger than the allowed limit.')),
  ),
}) {}

export class LiveFrameMalformed extends Schema.TaggedError<LiveFrameMalformed, { readonly brand: unique symbol }>()('LiveFrameMalformed', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Reconnect the live view in the Device panel; the stream sent a frame that could not be read.')),
  ),
}) {}

export const DeviceCockpitOperationError = Schema.Union([
  DeviceCockpitPersonOnly,
  DevicesOff,
  AgentAccessOff,
  DeviceNotOpen,
  DeviceChoiceNeeded,
  DeviceNotFound,
  DevicePlatformUnavailable,
  DeviceBootFailed,
  DeviceActionUnavailable,
  DeviceOperationFailed,
  DeviceInputInvalid,
  LiveTicketRefused,
  LiveInputRefused,
  DeviceToolInstallFailed,
  LiveFrameTooLarge,
  LiveFrameMalformed,
])
export type DeviceCockpitOperationError = typeof DeviceCockpitOperationError.Type

export const personOnlyError = () =>
  new DeviceCockpitPersonOnly({ message: 'Only a person can use the Device panel. Agents use the device tools when agent access is on.' })

export const devicesOffError = () => new DevicesOff({ message: 'Devices are off. Turn on Use devices in Device settings before using the device tools.' })

export const agentAccessOffError = () =>
  new AgentAccessOff({
    message:
      'Agent access to devices is off. Ask the person to turn on Agents can use devices in Device settings. This stops normal agent use; an agent with a free shell can get around it.',
  })

export const deviceNotOpenError = (deviceId?: string) =>
  new DeviceNotOpen({
    message:
      deviceId === undefined
        ? 'No device is open in this thread. Call device_open first.'
        : `Device ${deviceId} is not open in this thread. Call device_open first.`,
  })

export const deviceChoiceNeededError = () => new DeviceChoiceNeeded({ message: 'Both iOS and Android devices are available. Choose a platform or a device.' })

export const deviceNotFoundError = (deviceId?: string) =>
  new DeviceNotFound({
    message:
      deviceId === undefined
        ? 'No device was found. Call device.list to see the available devices.'
        : `Device ${deviceId} was not found. Call device.list to see the available devices.`,
  })
