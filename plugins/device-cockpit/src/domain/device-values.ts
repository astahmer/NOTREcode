import { Schema } from 'effect'

export const DevicePlatform = Schema.Literals(['ios', 'android'])
export type DevicePlatform = typeof DevicePlatform.Type

export const DeviceId = Schema.NonEmptyString.pipe(Schema.brand('DeviceId'))
export type DeviceId = typeof DeviceId.Type

export const asDeviceId = (value: string): DeviceId => Schema.decodeSync(DeviceId)(value)

export const Device = Schema.Struct({
  id: DeviceId,
  platform: DevicePlatform,
  name: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  booted: Schema.Boolean,
  physical: Schema.Boolean,
})
export type Device = typeof Device.Type

export const DeviceOrientation = Schema.Literals(['portrait', 'landscape_left', 'portrait_upside_down', 'landscape_right'])
export type DeviceOrientation = typeof DeviceOrientation.Type

export const Appearance = Schema.Literals(['light', 'dark'])
export type Appearance = typeof Appearance.Type

export const TextSize = Schema.Literals(['small', 'default', 'large', 'extra-large'])
export type TextSize = typeof TextSize.Type

export const ToggleSetting = Schema.Literals(['reduceMotion', 'increaseContrast', 'reduceTransparency', 'showBorders', 'voiceOver', 'networkEnabled'])
export type ToggleSetting = typeof ToggleSetting.Type

export const LiquidGlass = Schema.Literals(['clear', 'tinted'])
export type LiquidGlass = typeof LiquidGlass.Type

export const ColorFilter = Schema.Literals(['none', 'grayscale', 'red-green', 'green-red', 'blue-yellow'])
export type ColorFilter = typeof ColorFilter.Type

export const PermissionName = Schema.Literals([
  'camera',
  'microphone',
  'photos',
  'contacts',
  'calendar',
  'reminders',
  'location',
  'notifications',
  'motion',
  'media-library',
  'faceid',
])
export type PermissionName = typeof PermissionName.Type

export const PermissionDecision = Schema.Literals(['grant', 'revoke', 'reset'])
export type PermissionDecision = typeof PermissionDecision.Type

export const Latitude = Schema.Finite.check(Schema.isBetween({ minimum: -90, maximum: 90 }))
export type Latitude = typeof Latitude.Type

export const Longitude = Schema.Finite.check(Schema.isBetween({ minimum: -180, maximum: 180 }))
export type Longitude = typeof Longitude.Type

export const LocationFix = Schema.Struct({ latitude: Latitude, longitude: Longitude })
export type LocationFix = typeof LocationFix.Type

export const FoldShape = Schema.Literals(['closed', 'open', 'book', 'laptop'])
export type FoldShape = typeof FoldShape.Type

export const FoldStance = Schema.Literals(['laptop', 'tent'])
export type FoldStance = typeof FoldStance.Type

export const FoldPosture = Schema.Literals(['closed', 'open'])
export type FoldPosture = typeof FoldPosture.Type

export const platformLabel = (platform: DevicePlatform): string => (platform === 'ios' ? 'iOS' : 'Android')
