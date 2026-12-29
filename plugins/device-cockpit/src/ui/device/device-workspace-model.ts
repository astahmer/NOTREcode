/* oxlint-disable antislop/no-export-bag -- the workspace model's seam: the model schema, its initial value and the pure availability readers are used by the workspace views, its subscriptions and the tests. */
import { Schema } from 'effect'
import type { ThreeDAvailabilityInput } from '../../domain/device-3d.ts'
import { DeviceDetail } from '../../domain/device-detail.ts'
import { AccessibilitySnapshot, DeviceEventLogEntry } from '../../domain/device-info.ts'
import { PermissionName } from '../../domain/device-values.ts'
import { DeviceWorkspaceMenu } from './device-workspace-message.ts'
import { initialLiveScreenState, LiveScreenState as LiveScreenStateSchema } from './live-screen-state.ts'
import type { DeviceWorkspaceProps } from './device-workspace-types.ts'

const ScreenshotModel = Schema.Struct({
  bytes: Schema.Uint8Array,
  fileName: Schema.String,
})

export const DeviceWorkspaceModel = Schema.Struct({
  detail: Schema.NullOr(DeviceDetail),
  detailReading: Schema.Boolean,
  detailFailed: Schema.NullOr(Schema.String),
  wasVisible: Schema.Boolean,
  retryRequested: Schema.Boolean,
  pendingAction: Schema.NullOr(Schema.String),
  actionError: Schema.NullOr(Schema.String),
  workspaceError: Schema.NullOr(Schema.String),
  foldError: Schema.NullOr(Schema.String),
  screenshotPending: Schema.Boolean,
  screenshot: Schema.NullOr(ScreenshotModel),
  screenshotSeq: Schema.Finite,
  powerOffPending: Schema.Boolean,
  toolsOpen: Schema.Boolean,
  overlayOn: Schema.Boolean,
  overlayReading: Schema.Boolean,
  accessibility: Schema.NullOr(AccessibilitySnapshot),
  accessibilityError: Schema.NullOr(Schema.String),
  eventLogOpen: Schema.Boolean,
  eventLogEntries: Schema.Array(DeviceEventLogEntry),
  eventLogLoading: Schema.Boolean,
  eventLogError: Schema.NullOr(Schema.String),
  foregroundApp: Schema.NullOr(Schema.String),
  foregroundEpoch: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  foregroundReconnecting: Schema.Boolean,
  openMenu: DeviceWorkspaceMenu,
  openUrl: Schema.String,
  launchApp: Schema.String,
  latitude: Schema.String,
  longitude: Schema.String,
  permissionAppId: Schema.String,
  permission: PermissionName,
  pushText: Schema.String,
  viewMode: Schema.Literals(['flat', '3d']),
  restoreSeq: Schema.Finite,
  webglLost: Schema.Boolean,
  visible: Schema.Boolean,
  liveBridgeId: Schema.String,
  live: LiveScreenStateSchema,
})
export type DeviceWorkspaceModel = typeof DeviceWorkspaceModel.Type

export const initialDeviceWorkspaceModel = (viewMode: 'flat' | '3d' = 'flat', visible = true): DeviceWorkspaceModel => ({
  detail: null,
  detailReading: true,
  detailFailed: null,
  wasVisible: visible,
  retryRequested: false,
  pendingAction: null,
  actionError: null,
  workspaceError: null,
  foldError: null,
  screenshotPending: false,
  screenshot: null,
  screenshotSeq: 0,
  powerOffPending: false,
  toolsOpen: false,
  overlayOn: false,
  overlayReading: false,
  accessibility: null,
  accessibilityError: null,
  eventLogOpen: false,
  eventLogEntries: [],
  eventLogLoading: false,
  eventLogError: null,
  foregroundApp: null,
  foregroundEpoch: 0,
  foregroundReconnecting: false,
  openMenu: 'none',
  openUrl: '',
  launchApp: '',
  latitude: '',
  longitude: '',
  permissionAppId: '',
  permission: 'camera',
  pushText: '',
  viewMode,
  restoreSeq: 0,
  webglLost: false,
  visible,
  liveBridgeId: '',
  live: initialLiveScreenState,
})

const webglByDocument = new WeakMap<object, boolean>()

export const webglAvailableIn = (doc: Document | undefined): boolean => {
  if (doc === undefined) {
    return true
  }
  const cached = webglByDocument.get(doc)
  if (cached !== undefined) {
    return cached
  }
  let available: boolean
  try {
    const canvas = doc.createElement('canvas')
    available = canvas.getContext('webgl') !== null
  } catch {
    available = false
  }
  webglByDocument.set(doc, available)
  return available
}

interface WorkspaceAvailability extends ThreeDAvailabilityInput {
  readonly visible: boolean
}

export const availabilityOf = (model: DeviceWorkspaceModel, props: DeviceWorkspaceProps): WorkspaceAvailability => ({
  streaming: model.live.phase === 'streaming' && model.live.hasPicture,
  hasH264: model.live.media === null || model.live.media === 'h264',
  webglAvailable: (props.webglAvailable ?? webglAvailableIn(globalThis.document)) && !model.webglLost,
  accessibilityOverlay: model.overlayOn,
  visible: props.visible ?? model.visible,
})

export const canAct = (model: DeviceWorkspaceModel, props: DeviceWorkspaceProps): boolean =>
  model.detail !== null && model.pendingAction === null && availabilityOf(model, props).visible
