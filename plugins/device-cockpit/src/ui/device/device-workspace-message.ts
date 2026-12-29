import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { DeviceAction } from '../../domain/device-actions.ts'
import { DeviceDetail } from '../../domain/device-detail.ts'
import { AccessibilitySnapshot, DeviceEventLog } from '../../domain/device-info.ts'
import { LiveInputEvent } from '../../domain/device-input.ts'
import { DeviceOrientation, PermissionDecision, PermissionName, TextSize } from '../../domain/device-values.ts'
import { LiveScreenState } from './live-screen-state.ts'

export const DeviceWorkspaceMenu = Schema.Literals(['none', 'rotate', 'textSize', 'more'])
export type DeviceWorkspaceMenu = typeof DeviceWorkspaceMenu.Type

export const DeviceWorkspaceMessage = UiSchema.TaggedEnum({
  CompletedReadDetail: { detail: DeviceDetail },
  FailedReadDetail: { message: Schema.String },
  RequestedRetryDetail: {},
  VisibilityRead: { visible: Schema.Boolean },
  DetailVisibilityRead: { visible: Schema.Boolean },
  RequestedAction: { action: DeviceAction },
  CompletedAction: { action: DeviceAction, detail: DeviceDetail },
  FailedAction: { action: DeviceAction, message: Schema.String },
  ForegroundRead: { appId: Schema.NullOr(Schema.String) },
  ForegroundStreamEnded: {},
  ForegroundReconnectWatch: {},
  ToggledTools: {},
  ToggledOverlay: {},
  AccessibilityRead: { snapshot: AccessibilitySnapshot },
  AccessibilityFailed: { message: Schema.String },
  ToggledEventLog: {},
  EventLogRead: { log: DeviceEventLog },
  EventLogFailed: { message: Schema.String },
  UpdatedOpenUrl: { value: Schema.String },
  UpdatedLaunchApp: { value: Schema.String },
  UpdatedLatitude: { value: Schema.String },
  UpdatedLongitude: { value: Schema.String },
  UpdatedPermissionAppId: { value: Schema.String },
  UpdatedPermission: { value: PermissionName },
  UpdatedPushText: { value: Schema.String },
  PickedLocationPreset: { presetId: Schema.String },
  SubmittedOpenUrl: {},
  SubmittedLaunchApp: {},
  SubmittedLocation: {},
  SubmittedClearLocation: {},
  SubmittedPermission: { decision: PermissionDecision },
  SubmittedPush: {},
  RequestedInput: { event: LiveInputEvent },
  RequestedScreenshot: {},
  CapturedScreenshot: { bytes: Schema.Uint8Array, fileName: Schema.String },
  FailedScreenshot: { message: Schema.String },
  ToggledMenu: { menu: Schema.Literals(['rotate', 'textSize', 'more']) },
  ClosedMenu: {},
  MenuFocusRestored: {},
  PickedRotateOption: { value: DeviceOrientation },
  PickedTextSize: { value: TextSize },
  ClickedFloat: {},
  ClickedClosePanel: {},
  RequestedPowerOff: {},
  PoweredOff: {},
  FailedPowerOff: { message: Schema.String },
  OverlayToggledNoop: {},
  SelectedViewMode: { mode: Schema.Literals(['flat', '3d']) },
  Restored3DView: {},
  ThreeDContextLost: {},
  ThreeDHinge: { shape: Schema.Literals(['closed', 'open']) },
  LiveStateChanged: { state: LiveScreenState },
})
export type DeviceWorkspaceMessage = typeof DeviceWorkspaceMessage.Type
