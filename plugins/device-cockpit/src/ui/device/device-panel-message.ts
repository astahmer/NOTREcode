import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { DeviceCockpitState, DeviceSession as DeviceSessionSchema } from '../../domain/device-state.ts'
import { DeviceId, DevicePlatform as DevicePlatformSchema } from '../../domain/device-values.ts'

const DeviceTargetMessage = Schema.Struct({
  platform: DevicePlatformSchema,
  deviceId: DeviceId,
})
type DeviceTargetMessage = typeof DeviceTargetMessage.Type

export const DevicePanelMessage = UiSchema.TaggedEnum({
  CompletedReadPanelParams: {
    params: Schema.Record(Schema.String, Schema.String),
    instance: Schema.String,
  },
  StateReceived: { state: DeviceCockpitState },
  StateStreamFailed: { message: Schema.String },
  ReconnectWatch: {},
  ClickedRetryLoad: {},
  ClickedRefresh: {},
  Refreshed: { state: DeviceCockpitState },
  FailedRefresh: { message: Schema.String },
  ClickedOpen: { platform: DevicePlatformSchema, deviceId: DeviceId },
  Opened: { platform: DevicePlatformSchema, deviceId: DeviceId, session: DeviceSessionSchema },
  FailedOpen: { platform: DevicePlatformSchema, deviceId: DeviceId, message: Schema.String },
  ClickedStop: { platform: DevicePlatformSchema, deviceId: DeviceId },
  ClickedStopAll: {},
  Stopped: { platform: DevicePlatformSchema, deviceId: DeviceId },
  FailedStop: { platform: DevicePlatformSchema, deviceId: DeviceId, message: Schema.String },
  DismissedOperationError: {},
  DismissedStopError: {},
  Docked: {},
  DismissedWarning: { signature: Schema.String },
  ToggledWarningDetails: {},
  RequestedClosePanel: {},
  PanelCloseReady: {},
})
export type DevicePanelMessage = typeof DevicePanelMessage.Type
