import { Schema } from 'effect'
import {
  Appearance,
  ColorFilter,
  DeviceId,
  DeviceOrientation,
  DevicePlatform,
  FoldPosture,
  FoldShape,
  FoldStance,
  LiquidGlass,
  LocationFix,
  TextSize,
} from './device-values.ts'

export const DeviceFoldState = Schema.Struct({
  shape: Schema.NullOr(FoldShape),
  stance: Schema.NullOr(FoldStance),
  posture: Schema.NullOr(FoldPosture),
})
export type DeviceFoldState = typeof DeviceFoldState.Type

export const DeviceDetail = Schema.Struct({
  deviceId: DeviceId,
  platform: DevicePlatform,
  foregroundApp: Schema.NullOr(Schema.String),
  appearance: Schema.NullOr(Appearance),
  textSize: Schema.NullOr(TextSize),
  reduceMotion: Schema.NullOr(Schema.Boolean),
  increaseContrast: Schema.NullOr(Schema.Boolean),
  reduceTransparency: Schema.NullOr(Schema.Boolean),
  showBorders: Schema.NullOr(Schema.Boolean),
  voiceOver: Schema.NullOr(Schema.Boolean),
  networkEnabled: Schema.NullOr(Schema.Boolean),
  liquidGlass: Schema.NullOr(LiquidGlass),
  colorFilter: Schema.NullOr(ColorFilter),
  orientation: Schema.NullOr(DeviceOrientation),
  location: Schema.NullOr(LocationFix),
  fold: DeviceFoldState,
})
export type DeviceDetail = typeof DeviceDetail.Type

export const emptyDeviceFoldState: DeviceFoldState = { shape: null, stance: null, posture: null }
