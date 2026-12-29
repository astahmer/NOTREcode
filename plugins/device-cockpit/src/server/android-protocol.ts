/* oxlint-disable antislop/no-export-bag -- the Android protocol parsers are the one pure device-text seam the Android platform and its tests read together; a namespace class would only add a level between each parser and its test. */
import type { AccessibilityElement, AccessibilitySnapshot } from '../domain/device-info.ts'
import type { FoldPosture, DeviceOrientation, TextSize } from '../domain/device-values.ts'
import { isJsonObject, jsonArrayOf } from './json.ts'
import type { Json } from './json.ts'

export const ANDROID_ORIENTATION_ORDER: ReadonlyArray<DeviceOrientation> = ['portrait', 'landscape_left', 'portrait_upside_down', 'landscape_right']

const orientationIndex = (orientation: DeviceOrientation): number => ANDROID_ORIENTATION_ORDER.indexOf(orientation)

export const adjustOrientationForNaturalLandscape = (requested: DeviceOrientation, naturalLandscape: boolean): DeviceOrientation => {
  if (!naturalLandscape) {
    return requested
  }
  const index = orientationIndex(requested)
  return ANDROID_ORIENTATION_ORDER[(index + 3) % ANDROID_ORIENTATION_ORDER.length] ?? 'portrait'
}

export const lockRotationForOrientation = (orientation: DeviceOrientation): number => orientationIndex(orientation)

export const gravityForOrientation = (orientation: DeviceOrientation): string => {
  switch (orientation) {
    case 'portrait':
      return '0:9.81:0'
    case 'landscape_left':
      return '9.81:0:0'
    case 'portrait_upside_down':
      return '0:-9.81:0'
    case 'landscape_right':
      return '-9.81:0:0'
  }
}

export const nextAndroidOrientation = (current: DeviceOrientation): DeviceOrientation => {
  const index = orientationIndex(current)
  return ANDROID_ORIENTATION_ORDER[(index + 1) % ANDROID_ORIENTATION_ORDER.length] ?? 'portrait'
}

export const orientationFromDimensions = (width: number, height: number): DeviceOrientation => (width > height ? 'landscape_left' : 'portrait')

export const orientationForRotation = (rotation: number, naturalLandscape: boolean): DeviceOrientation => {
  const offset = naturalLandscape ? 1 : 0
  const normalized = ((Math.trunc(rotation) % 4) + 4) % 4
  return ANDROID_ORIENTATION_ORDER[(offset + normalized) % ANDROID_ORIENTATION_ORDER.length] ?? 'portrait'
}

export const parseWmSize = (stdout: string): { readonly width: number; readonly height: number } | null => {
  let match: RegExpExecArray | null = null
  for (const candidate of stdout.matchAll(/size:\s*(\d+)x(\d+)/gu)) {
    match = candidate
  }
  if (match === null) {
    return null
  }
  const width = Number(match[1])
  const height = Number(match[2])
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null
}

export const parseDisplayRotation = (stdout: string): number | null => {
  const match = /\bm(?:Current|Display)?Rotation=(?:ROTATION_)?(0|1|2|3|90|180|270)\b/u.exec(stdout)
  if (match === null) {
    return null
  }
  const value = Number(match[1])
  if (!Number.isFinite(value)) {
    return null
  }
  return value > 3 ? value / 90 : value
}

const foregroundPatterns: ReadonlyArray<RegExp> = [
  /mCurrentFocus=Window\{[^}]*\s([^\s}/]+\/[^\s}]+)\}/u,
  /mFocusedApp=ActivityRecord\{[^}]*\s([^\s}/]+\/[^\s}]+)(?:\s|\})/u,
  /mInputMethodTarget=Window\{[^}]*\s([^\s}/]+\/[^\s}]+)\}/u,
  /topResumedActivity=ActivityRecord\{[^}]*\s([^\s}/]+\/[^\s}]+)(?:\s|\})/u,
  /mResumedActivity: ActivityRecord\{[^}]*\s([^\s}/]+\/[^\s}]+)(?:\s|\})/u,
]

export const parseForegroundPackage = (stdout: string): string | null => {
  for (const pattern of foregroundPatterns) {
    const captured = pattern.exec(stdout)?.[1]
    if (captured === undefined) {
      continue
    }
    const raw = (captured.split('/')[0] ?? '').trim()
    const suffixStart = raw.indexOf('(')
    const packageName = suffixStart >= 0 && raw.endsWith(')') ? raw.slice(0, suffixStart).trim() : raw
    if (/^[A-Za-z0-9_.]+$/u.test(packageName) && packageName !== 'null') {
      return packageName
    }
  }
  return null
}

export const parseNightMode = (stdout: string | null): 'light' | 'dark' | null => {
  if (stdout === null) {
    return null
  }
  const raw = stdout.trim()
  if (raw === '') {
    return null
  }
  const matched = /Night mode:\s*(\S+)/iu.exec(raw)?.[1]?.toLowerCase() ?? raw.toLowerCase()
  if (matched === 'yes') {
    return 'dark'
  }
  if (matched === 'no') {
    return 'light'
  }
  return null
}

export const parseTextSize = (stdout: string | null): TextSize | null => {
  if (stdout === null) {
    return null
  }
  const raw = stdout.trim()
  if (raw === '' || raw === 'null') {
    return null
  }
  const scale = Number(raw)
  if (!Number.isFinite(scale) || scale <= 0) {
    return null
  }
  if (scale <= 0.9) {
    return 'small'
  }
  if (scale >= 1.25) {
    return 'extra-large'
  }
  if (scale >= 1.1) {
    return 'large'
  }
  return 'default'
}

export const parseReduceMotion = (stdout: string | null): boolean | null => {
  if (stdout === null) {
    return null
  }
  const raw = stdout.trim()
  if (raw === '' || raw === 'null') {
    return null
  }
  const value = Number(raw)
  return Number.isFinite(value) ? value === 0 : null
}

export const parseNetworkEnabled = (stdout: string | null): boolean | null => {
  if (stdout === null) {
    return null
  }
  const raw = stdout.trim()
  if (raw === '1') {
    return true
  }
  if (raw === '0') {
    return false
  }
  return null
}

export const parseGetprop = (stdout: string) => {
  const props: Record<string, string> = {}
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '') {
      continue
    }
    const bracketed = /^\[([^\]]*)\]:\s*\[(.*)\]\s*$/u.exec(line)
    if (bracketed !== null) {
      props[bracketed[1] ?? ''] = bracketed[2] ?? ''
      continue
    }
    const equals = /^([^=\s]+)=(.*)$/u.exec(line)
    if (equals !== null) {
      props[equals[1] ?? ''] = equals[2] ?? ''
    }
  }
  return props
}

export const isEmulatorProps = (props: Readonly<Record<string, string>>): boolean => props['ro.kernel.qemu'] === '1' || props['ro.boot.qemu'] === '1'

export const physicalNameFromProps = (props: Readonly<Record<string, string>>, serial: string): string => {
  const model = props['ro.product.model']?.trim() ?? ''
  const manufacturer = props['ro.product.manufacturer']?.trim() ?? ''
  if (model === '') {
    return serial
  }
  return manufacturer === '' ? model : `${manufacturer} ${model}`
}

export const androidVersionFromRelease = (release: string | null | undefined): string => {
  const trimmed = release?.trim() ?? ''
  if (trimmed === '') {
    return 'Android'
  }
  return `Android ${/^\d+$/u.test(trimmed) ? `${trimmed}.0` : trimmed}`
}

export const versionFromProps = (props: Readonly<Record<string, string>>): string => androidVersionFromRelease(props['ro.build.version.release'])

interface AdbDeviceLine {
  readonly serial: string
  readonly state: string
}

export const parseAdbDevices = (stdout: string): ReadonlyArray<AdbDeviceLine> => {
  const devices: Array<AdbDeviceLine> = []
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('List of devices') || line.startsWith('*')) {
      continue
    }
    const parts = line.split(/\s+/u)
    const serial = parts[0] ?? ''
    const state = parts[1] ?? ''
    if (serial !== '' && state !== '') {
      devices.push({ serial, state })
    }
  }
  return devices
}

export const parseAvdName = (stdout: string): string | null => {
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line === '' || line === 'OK') {
      continue
    }
    if (line === 'KO' || line.startsWith('KO:')) {
      return null
    }
    return line
  }
  return null
}

const SEMU_MAGIC = 0x53_45_4d_55
const SEMU_VERSION = 1
const SEMU_HEADER_BYTES = 16

interface SemuFrame {
  readonly hasHeader: boolean
  readonly flags: number
  readonly keyframe: boolean
  readonly timestamp: number | null
  readonly data: Uint8Array
}

export const parseSemuFrame = (bytes: Uint8Array): SemuFrame => {
  if (bytes.length >= SEMU_HEADER_BYTES) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (view.getUint32(0, false) === SEMU_MAGIC && bytes[4] === SEMU_VERSION) {
      const flags = bytes[5] ?? 0
      const timestampBig = view.getBigUint64(8, false)
      const timestamp = timestampBig <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(timestampBig) : null
      return {
        hasHeader: true,
        flags,
        keyframe: (flags & 1) !== 0,
        timestamp,
        data: bytes.subarray(SEMU_HEADER_BYTES),
      }
    }
  }
  return { hasHeader: false, flags: 0, keyframe: false, timestamp: null, data: bytes }
}

const hexByte = (value: number): string => value.toString(16).toUpperCase().padStart(2, '0')

interface AnnexBScan {
  readonly codec: string | null
  readonly hasIdr: boolean
}

export const scanAnnexB = (bytes: Uint8Array): AnnexBScan => {
  const starts: Array<{ readonly at: number; readonly size: number }> = []
  let index = 0
  while (index + 2 < bytes.length) {
    if (bytes[index] === 0 && bytes[index + 1] === 0 && bytes[index + 2] === 1) {
      starts.push({ at: index, size: 3 })
      index += 3
    } else if (index + 3 < bytes.length && bytes[index] === 0 && bytes[index + 1] === 0 && bytes[index + 2] === 0 && bytes[index + 3] === 1) {
      starts.push({ at: index, size: 4 })
      index += 4
    } else {
      index += 1
    }
  }
  let codec: string | null = null
  let hasIdr = false
  for (let position = 0; position < starts.length; position += 1) {
    const start = starts[position]
    if (start === undefined) {
      continue
    }
    const headerAt = start.at + start.size
    if (headerAt >= bytes.length) {
      continue
    }
    const nalType = (bytes[headerAt] ?? 0) & 0x1f
    if (nalType === 5) {
      hasIdr = true
    }
    if (nalType === 7 && codec === null && headerAt + 3 < bytes.length) {
      codec = `avc1.${hexByte(bytes[headerAt + 1] ?? 0)}${hexByte(bytes[headerAt + 2] ?? 0)}${hexByte(bytes[headerAt + 3] ?? 0)}`
    }
  }
  return { codec, hasIdr }
}

const clampUnit = (value: number): number => Math.min(1, Math.max(0, value))

const finiteNumber = (value: Json | null | undefined): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)

const positiveInt = (value: Json | null | undefined): number | null => {
  const number = finiteNumber(value)
  if (number === null) {
    return null
  }
  const truncated = Math.trunc(number)
  return truncated > 0 ? truncated : null
}

const nonEmptyString = (value: Json | null | undefined): string => (typeof value === 'string' ? value.trim() : '')

type AndroidAccessibilityResult = { readonly ok: true; readonly snapshot: AccessibilitySnapshot } | { readonly ok: false; readonly error: string }

export const parseAndroidAccessibility = (body: Json | null): AndroidAccessibilityResult => {
  if (!isJsonObject(body)) {
    return { ok: false, error: 'The accessibility snapshot could not be read.' }
  }
  if (body['ok'] === false) {
    const message =
      typeof body['error'] === 'string' && body['error'].trim() !== ''
        ? body['error'].trim()
        : typeof body['message'] === 'string' && body['message'].trim() !== ''
          ? body['message'].trim()
          : 'Accessibility is unavailable.'
    return { ok: false, error: message }
  }
  const screen = body['screen']
  if (!isJsonObject(screen)) {
    return { ok: false, error: 'The accessibility snapshot has no screen size.' }
  }
  const width = positiveInt(screen['width'])
  const height = positiveInt(screen['height'])
  if (width === null || height === null) {
    return { ok: false, error: 'The accessibility snapshot has no screen size.' }
  }
  const elements: Array<AccessibilityElement> = []
  const nodes = jsonArrayOf(body['nodes']) ?? []
  let index = 0
  for (const rawNode of nodes) {
    if (!isJsonObject(rawNode)) {
      continue
    }
    const bounds = rawNode['bounds']
    if (!isJsonObject(bounds)) {
      continue
    }
    const left = finiteNumber(bounds['left'])
    const top = finiteNumber(bounds['top'])
    const right = finiteNumber(bounds['right'])
    const bottom = finiteNumber(bounds['bottom'])
    if (left === null || top === null || right === null || bottom === null || right <= left || bottom <= top) {
      continue
    }
    const x = clampUnit(left / width)
    const y = clampUnit(top / height)
    const frameWidth = Math.min(clampUnit((right - left) / width), 1 - x)
    const frameHeight = Math.min(clampUnit((bottom - top) / height), 1 - y)
    if (frameWidth <= 0 || frameHeight <= 0) {
      continue
    }
    const text = nonEmptyString(rawNode['text'])
    const contentDescription = nonEmptyString(rawNode['contentDescription'])
    const resourceId = nonEmptyString(rawNode['resourceId'])
    const className = nonEmptyString(rawNode['className'])
    const fallbackId = nonEmptyString(rawNode['id'])
    const id = fallbackId !== '' ? fallbackId : String(index)
    const label = contentDescription !== '' ? contentDescription : text !== '' ? text : resourceId
    const value = contentDescription !== '' && text !== '' ? text : null
    elements.push({
      id,
      label,
      role: className === '' ? 'view' : className,
      value,
      enabled: rawNode['enabled'] === true,
      frame: { x, y, width: frameWidth, height: frameHeight },
    })
    index += 1
  }
  return { ok: true, snapshot: { screen: { width, height }, elements } }
}

export const foldSensorUnsupported = (stdout: string): boolean =>
  /KO:\s*(?:unknown sensor name:\s*'?hinge-angle0'?|'hinge-angle0' sensor is disabled)/iu.test(stdout)

export const parseHingeAngle = (stdout: string): number | null => {
  if (foldSensorUnsupported(stdout)) {
    return null
  }
  const matched = /hinge-angle0\s*=\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(stdout)?.[1]
  if (matched === undefined) {
    return null
  }
  const angle = Number(matched)
  return Number.isFinite(angle) ? angle : null
}

export const parseDeviceStatePosture = (stdout: string | null): FoldPosture | null => {
  if (stdout === null) {
    return null
  }
  const base = /Base state:.*?name='([A-Z_]+)'/u.exec(stdout)?.[1] ?? /name='([A-Z_]+)'/u.exec(stdout)?.[1]
  if (base === undefined) {
    return null
  }
  if (base === 'CLOSED') {
    return 'closed'
  }
  if (base === 'OPENED') {
    return 'open'
  }
  return null
}

export const postureFromHingeAngle = (angle: number): FoldPosture | null => {
  if (angle <= 5) {
    return 'closed'
  }
  if (angle >= 175) {
    return 'open'
  }
  return null
}

export interface FoldStatus {
  readonly supported: boolean
  readonly posture: FoldPosture | null
}

export const parseFoldStatus = (sensorStdout: string, stateStdout: string | null): FoldStatus => {
  if (foldSensorUnsupported(sensorStdout)) {
    return { supported: false, posture: null }
  }
  const angle = parseHingeAngle(sensorStdout)
  if (angle === null) {
    return { supported: false, posture: null }
  }
  return { supported: true, posture: parseDeviceStatePosture(stateStdout) ?? postureFromHingeAngle(angle) }
}
