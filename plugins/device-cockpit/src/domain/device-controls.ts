/* oxlint-disable antislop/no-export-bag -- the device control options, formatters and parsers are shared by the device workspace views and their tests; a namespace class would only add a level between them. */
import { permissionLabel, permissionSupportedOn } from './device-actions.ts'
import type { DeviceDetail } from './device-detail.ts'
import type { Appearance, DeviceOrientation, DevicePlatform, FoldPosture, FoldShape, FoldStance, PermissionName, TextSize } from './device-values.ts'

export const androidRotateOptions: ReadonlyArray<{ readonly value: DeviceOrientation; readonly label: string }> = [
  { value: 'portrait', label: 'Portrait' },
  { value: 'landscape_left', label: 'Landscape' },
]

export const appearanceTooltip = (current: Appearance | null): string => (current === 'dark' ? 'Switch device to light mode' : 'Switch device to dark mode')

export const nextAppearance = (current: Appearance | null): Appearance => (current === 'dark' ? 'light' : 'dark')

export interface Choice<Value extends string> {
  readonly value: Value
  readonly label: string
}

export const textSizeOptions: ReadonlyArray<Choice<TextSize>> = [
  { value: 'small', label: 'Small' },
  { value: 'default', label: 'Default' },
  { value: 'large', label: 'Large' },
  { value: 'extra-large', label: 'Extra large' },
]

export const colorFilterOptions = [
  { value: 'none', label: 'None' },
  { value: 'grayscale', label: 'Grayscale' },
  { value: 'red-green', label: 'Red / green (protanopia)' },
  { value: 'green-red', label: 'Green / red (deuteranopia)' },
  { value: 'blue-yellow', label: 'Blue / yellow (tritanopia)' },
] as const

export const androidOrientationOptions: ReadonlyArray<Choice<DeviceOrientation>> = [
  { value: 'portrait', label: 'Portrait' },
  { value: 'landscape_left', label: 'Landscape left' },
  { value: 'portrait_upside_down', label: 'Upside down' },
  { value: 'landscape_right', label: 'Landscape right' },
]

const permissionOrder: ReadonlyArray<PermissionName> = [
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
]

export const permissionOptions = (platform: DevicePlatform): ReadonlyArray<Choice<PermissionName>> =>
  permissionOrder.flatMap(value => (permissionSupportedOn(platform, value) ? [{ value, label: permissionLabel(platform, value) }] : []))

export const toggleOptions = (
  platform: DevicePlatform,
): ReadonlyArray<Choice<'reduceMotion' | 'increaseContrast' | 'reduceTransparency' | 'showBorders' | 'voiceOver' | 'networkEnabled'>> =>
  platform === 'ios'
    ? [
        { value: 'reduceMotion', label: 'Reduce Motion' },
        { value: 'increaseContrast', label: 'Increase Contrast' },
        { value: 'reduceTransparency', label: 'Reduce Transparency' },
        { value: 'showBorders', label: 'Show Borders' },
        { value: 'voiceOver', label: 'VoiceOver' },
      ]
    : [
        { value: 'reduceMotion', label: 'Reduce Motion' },
        { value: 'networkEnabled', label: 'Network' },
      ]

export const locationPresets = [
  { id: 'san-francisco', label: 'San Francisco', latitude: '37.7749', longitude: '-122.4194' },
  { id: 'new-york', label: 'New York', latitude: '40.7128', longitude: '-74.006' },
  { id: 'london', label: 'London', latitude: '51.5074', longitude: '-0.1278' },
  { id: 'stockholm', label: 'Stockholm', latitude: '59.3293', longitude: '18.0686' },
  { id: 'tokyo', label: 'Tokyo', latitude: '35.6762', longitude: '139.6503' },
] as const

const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/u

const parseBounded = (text: string, bound: number): number | null => {
  const trimmed = text.trim()
  if (!decimal.test(trimmed)) {
    return null
  }
  const value = Number(trimmed)
  return Number.isFinite(value) && value >= -bound && value <= bound ? value : null
}

export const parseLatitude = (text: string): number | null => parseBounded(text, 90)
export const parseLongitude = (text: string): number | null => parseBounded(text, 180)

export const locationFixFromInput = (latitude: string, longitude: string): { readonly latitude: number; readonly longitude: number } | null => {
  const lat = parseLatitude(latitude)
  const lon = parseLongitude(longitude)
  return lat === null || lon === null ? null : { latitude: lat, longitude: lon }
}

export const isDuoDevice = (name: string): boolean => /(?:^|\s)iphone duo$/iu.test(name.trim())

export const supportsDuoFold = (detail: DeviceDetail | null): boolean => detail !== null && detail.platform === 'ios' && detail.fold.shape !== null

export const supportsAndroidFold = (detail: DeviceDetail | null): boolean => detail !== null && detail.platform === 'android' && detail.fold.posture !== null

export const duoShapeOptions = (stance: FoldStance | null): ReadonlyArray<Choice<FoldShape>> => [
  { value: 'closed', label: 'Closed' },
  { value: 'open', label: 'Open' },
  stance === 'tent' ? { value: 'book', label: 'Book' } : { value: 'laptop', label: 'Laptop' },
]

export const duoStanceOptions: ReadonlyArray<Choice<FoldStance>> = [
  { value: 'laptop', label: 'Laptop stand' },
  { value: 'tent', label: 'Tent stand' },
]

export const androidFoldOptions: ReadonlyArray<Choice<FoldPosture>> = [
  { value: 'closed', label: 'Fold device' },
  { value: 'open', label: 'Unfold device' },
]

export const sanitizeScreenshotName = (name: string): string => {
  const cleaned = name
    .normalize('NFKD')
    .replaceAll(/[^\w-]+/gu, '-')
    .replaceAll(/-+/gu, '-')
    .replaceAll(/^-|-$/gu, '')
    .slice(0, 64)
  return cleaned === '' ? 'device' : cleaned
}

const padWith = (value: number, size = 2): string => String(value).padStart(size, '0')

const timestampPart = (timestampMs: number): string => {
  const date = new Date(timestampMs)
  return `${date.getUTCFullYear()}-${padWith(date.getUTCMonth() + 1)}-${padWith(date.getUTCDate())}-${padWith(date.getUTCHours())}-${padWith(date.getUTCMinutes())}-${padWith(date.getUTCSeconds())}-${padWith(date.getUTCMilliseconds(), 3)}`
}

export const screenshotFileName = (deviceName: string, timestampMs: number): string => `${sanitizeScreenshotName(deviceName)}-${timestampPart(timestampMs)}.png`

export const formatEventTime = (at: number): string => {
  const date = new Date(at)
  return `${padWith(date.getHours())}:${padWith(date.getMinutes())}:${padWith(date.getSeconds())}`
}
