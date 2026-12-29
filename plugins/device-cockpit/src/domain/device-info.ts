import { Schema } from 'effect'

const AccessibilityFrame = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
})
type AccessibilityFrame = typeof AccessibilityFrame.Type

export const AccessibilityElement = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  role: Schema.String,
  value: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  frame: AccessibilityFrame,
})
export type AccessibilityElement = typeof AccessibilityElement.Type

export const AccessibilitySnapshot = Schema.Struct({
  screen: Schema.Struct({
    width: Schema.Int.check(Schema.isGreaterThan(0)),
    height: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  elements: Schema.Array(AccessibilityElement),
})
export type AccessibilitySnapshot = typeof AccessibilitySnapshot.Type

export const DeviceEventLogEntry = Schema.Struct({
  at: Schema.Finite,
  summary: Schema.String,
})
export type DeviceEventLogEntry = typeof DeviceEventLogEntry.Type

export const DeviceEventLog = Schema.Struct({ entries: Schema.Array(DeviceEventLogEntry) })
export type DeviceEventLog = typeof DeviceEventLog.Type

export const DeviceForegroundApp = Schema.Struct({ appId: Schema.NullOr(Schema.String) })
export type DeviceForegroundApp = typeof DeviceForegroundApp.Type

export const DEVICE_EVENT_LOG_LIMIT = 100

export const newestDeviceEventLog = (entries: ReadonlyArray<DeviceEventLogEntry>): DeviceEventLog => ({
  entries: entries.slice(-DEVICE_EVENT_LOG_LIMIT),
})
