/* oxlint-disable antislop/no-export-bag -- the iOS protocol parsers are the one packet seam the iOS platform, the input translator and the tests read together; a namespace class would only add a level between each parser and its test. */
import { newestDeviceEventLog } from '../domain/device-info.ts'
import type { AccessibilityElement, AccessibilitySnapshot, DeviceEventLogEntry, DeviceForegroundApp } from '../domain/device-info.ts'
import { LIVE_FRAME_MAX_BYTES, quarterTurnsForOrientation } from '../domain/device-live.ts'
import type { LiveScreenInfo } from '../domain/device-live.ts'
import type { DeviceOrientation } from '../domain/device-values.ts'
import { isJsonObject, jsonArrayOf, parseJsonLine } from './json.ts'
import type { Json, JsonObject } from './json.ts'

const textDecoder = new TextDecoder()
const textEncoder = new TextEncoder()

const INPUT_UNAVAILABLE_REASON = 'Simulator input is unavailable'

export interface IosConfigSnapshot {
  readonly width: number
  readonly height: number
  readonly observedOrientation: DeviceOrientation | null
  readonly inputUnavailable: boolean
}

const observedOrientationOf = (value: Json | null | undefined): DeviceOrientation | null => {
  if (value === 'portrait' || value === 'landscape_left' || value === 'portrait_upside_down' || value === 'landscape_right') {
    return value
  }
  return null
}

const positiveInteger = (value: Json | null | undefined): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0
  }
  return Math.trunc(value)
}

export const parseIosConfig = (value: Json | null | undefined): IosConfigSnapshot | null => {
  if (!isJsonObject(value)) {
    return null
  }
  return {
    width: positiveInteger(value['width']),
    height: positiveInteger(value['height']),
    observedOrientation: observedOrientationOf(value['screenOrientation']),
    inputUnavailable: value['inputUnavailable'] === true,
  }
}

export const parseIosConfigBytes = (bytes: Uint8Array): IosConfigSnapshot | null => parseIosConfig(parseJsonLine(textDecoder.decode(bytes)))

export const screenInfoFromConfig = (config: IosConfigSnapshot, fallbackOrientation: DeviceOrientation): LiveScreenInfo | null => {
  if (config.width <= 0 || config.height <= 0) {
    return null
  }
  const orientation = config.observedOrientation ?? fallbackOrientation
  return {
    width: config.width,
    height: config.height,
    orientation,
    quarterTurns: quarterTurnsForOrientation(orientation),
    inputAvailable: !config.inputUnavailable,
    inputUnavailableReason: config.inputUnavailable ? INPUT_UNAVAILABLE_REASON : null,
  }
}

const utf8Bytes = (text: string): Uint8Array => textEncoder.encode(text)

export const taggedMessage = (tag: number, payload?: Json): Uint8Array => {
  if (payload === undefined) {
    return Uint8Array.of(tag)
  }
  const json = utf8Bytes(JSON.stringify(payload))
  const message = new Uint8Array(1 + json.length)
  message[0] = tag
  message.set(json, 1)
  return message
}

export interface TaggedMessage {
  readonly tag: number
  readonly payload: Json | null
}

export const parseTaggedMessage = (bytes: Uint8Array): TaggedMessage | null => {
  if (bytes.length === 0) {
    return null
  }
  const tag = bytes[0] ?? 0
  if (bytes.length === 1) {
    return { tag, payload: null }
  }
  return { tag, payload: parseJsonLine(textDecoder.decode(bytes.subarray(1))) }
}

interface AvccRecord {
  readonly tag: number
  readonly payload: Uint8Array
}

export interface AvccParseStep {
  readonly records: Array<AvccRecord>
  readonly rest: Uint8Array
  readonly tooLargeLength: number | null
}

export const parseAvccChunk = (pending: Uint8Array, chunk: Uint8Array, limit: number = LIVE_FRAME_MAX_BYTES): AvccParseStep => {
  if (pending.length === 0) {
    return parseAvccView(chunk, limit)
  }
  if (chunk.length === 0) {
    return parseAvccView(pending, limit)
  }
  const combined = new Uint8Array(pending.length + chunk.length)
  combined.set(pending, 0)
  combined.set(chunk, pending.length)
  const parsed = parseAvccView(combined, limit)
  return { records: parsed.records, rest: parsed.rest.slice(), tooLargeLength: parsed.tooLargeLength }
}

const parseAvccView = (bytes: Uint8Array, limit: number): AvccParseStep => {
  const records: Array<AvccRecord> = []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0
  while (bytes.length - offset >= 4) {
    const length = view.getUint32(offset, false)
    if (length > limit) {
      return { records, rest: bytes.slice(offset), tooLargeLength: length }
    }
    if (length < 1) {
      offset += 4
      continue
    }
    if (bytes.length - offset < 4 + length) {
      break
    }
    const tag = bytes[offset + 4] ?? 0
    const payload = bytes.slice(offset + 5, offset + 4 + length)
    records.push({ tag, payload })
    offset += 4 + length
  }
  return { records, rest: bytes.slice(offset), tooLargeLength: null }
}

const findDoubleCrlf = (bytes: Uint8Array, from: number): number => {
  for (let index = from; index + 3 < bytes.length; index += 1) {
    if (bytes[index] === 0x0d && bytes[index + 1] === 0x0a && bytes[index + 2] === 0x0d && bytes[index + 3] === 0x0a) {
      return index
    }
  }
  return -1
}

const concatBytes = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const combined = new Uint8Array(left.length + right.length)
  combined.set(left, 0)
  combined.set(right, left.length)
  return combined
}

export interface MjpegChunk {
  readonly frames: Array<Uint8Array>
  readonly rest: Uint8Array
}

export const parseMjpegChunk = (pending: Uint8Array, chunk: Uint8Array): MjpegChunk => {
  const bytes = pending.length === 0 ? chunk : concatBytes(pending, chunk)
  const frames: Array<Uint8Array> = []
  let offset = 0
  for (;;) {
    while (offset < bytes.length && (bytes[offset] === 0x0d || bytes[offset] === 0x0a)) {
      offset += 1
    }
    if (offset >= bytes.length) {
      return { frames, rest: new Uint8Array() }
    }
    if (bytes[offset] === 0x2d && bytes[offset + 1] === 0x2d) {
      let lineEnd = -1
      for (let index = offset + 2; index + 1 < bytes.length; index += 1) {
        if (bytes[index] === 0x0d && bytes[index + 1] === 0x0a) {
          lineEnd = index + 2
          break
        }
      }
      if (lineEnd < 0) {
        return { frames, rest: bytes.slice(offset) }
      }
      offset = lineEnd
      continue
    }
    const headerEnd = findDoubleCrlf(bytes, offset)
    if (headerEnd < 0) {
      return { frames, rest: bytes.slice(offset) }
    }
    const headers = textDecoder.decode(bytes.subarray(offset, headerEnd))
    const match = /Content-Length:\s*(\d+)/iu.exec(headers)
    const dataStart = headerEnd + 4
    if (match === null) {
      offset = dataStart
      continue
    }
    const size = Number(match[1] ?? '0')
    if (!Number.isFinite(size) || size <= 0) {
      offset = dataStart
      continue
    }
    if (bytes.length - dataStart < size) {
      return { frames, rest: bytes.slice(offset) }
    }
    frames.push(bytes.slice(dataStart, dataStart + size))
    offset = dataStart + size
  }
}

export interface SseParserState {
  readonly buffer: string
  readonly dataLines: ReadonlyArray<string>
}

export const initialSseState: SseParserState = { buffer: '', dataLines: [] }

export interface SseParseResult {
  readonly events: ReadonlyArray<string>
  readonly state: SseParserState
}

export const parseSseText = (state: SseParserState, text: string): SseParseResult => {
  const events: Array<string> = []
  const combined = state.buffer + text
  const lines = combined.split('\n')
  const buffer = lines.pop() ?? ''
  let dataLines = [...state.dataLines]
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      if (dataLines.length > 0) {
        events.push(dataLines.join('\n'))
        dataLines = []
      }
      continue
    }
    if (line.startsWith(':')) {
      continue
    }
    if (line.startsWith('data:')) {
      const remainder = line.slice(5)
      dataLines.push(remainder.startsWith(' ') ? remainder.slice(1) : remainder)
    }
  }
  return { events, state: { buffer, dataLines } }
}

const summaryFromFields = (record: JsonObject): string => {
  const kind = typeof record['kind'] === 'string' ? record['kind'] : 'event'
  const action = typeof record['action'] === 'string' ? ` ${record['action']}` : ''
  const status = record['status'] === 'error' ? ' (failed)' : ''
  return `${kind}${action}${status}`
}

const eventLogEntryFromValue = (value: Json): DeviceEventLogEntry | null => {
  if (!isJsonObject(value)) {
    return null
  }
  const rawTime = value['timestamp']
  let at = 0
  if (typeof rawTime === 'number' && Number.isFinite(rawTime)) {
    at = rawTime
  } else if (typeof rawTime === 'string') {
    const parsed = Date.parse(rawTime)
    at = Number.isNaN(parsed) ? 0 : parsed
  }
  const summary =
    typeof value['summary'] === 'string' && value['summary'].trim() !== ''
      ? value['summary']
      : typeof value['msg'] === 'string' && value['msg'].trim() !== ''
        ? value['msg']
        : summaryFromFields(value)
  return { at, summary }
}

export const eventLogBatchFromSse = (
  value: Json | null,
): { readonly reset: ReadonlyArray<DeviceEventLogEntry> } | { readonly append: DeviceEventLogEntry } | null => {
  if (!isJsonObject(value)) {
    return null
  }
  const events = jsonArrayOf(value['events'])
  if (events !== null) {
    const entries: Array<DeviceEventLogEntry> = []
    for (const item of events) {
      const entry = eventLogEntryFromValue(item)
      if (entry !== null) {
        entries.push(entry)
      }
    }
    return { reset: newestDeviceEventLog(entries).entries }
  }
  if (value['event'] !== undefined) {
    const entry = eventLogEntryFromValue(value['event'])
    return entry === null ? null : { append: entry }
  }
  return null
}

const appIdFromValue = (value: Json | null | undefined): string | null => {
  if (typeof value !== 'string') {
    return null
  }
  const trimmed = value.trim()
  if (trimmed === '') {
    return null
  }
  const suffixStart = trimmed.indexOf('(')
  const withoutSuffix = suffixStart >= 0 && trimmed.endsWith(')') ? trimmed.slice(0, suffixStart).trim() : trimmed
  return withoutSuffix === '' ? null : withoutSuffix
}

export const foregroundAppFromAppState = (value: Json | null): DeviceForegroundApp | null => {
  if (!isJsonObject(value)) {
    return null
  }
  const direct = appIdFromValue(value['bundleId'])
  if (direct !== null) {
    return { appId: direct }
  }
  const nested = value['app']
  if (isJsonObject(nested)) {
    const nestedId = appIdFromValue(nested['bundleId'])
    if (nestedId !== null) {
      return { appId: nestedId }
    }
  }
  return { appId: null }
}

const clampUnit = (value: number): number => Math.min(1, Math.max(0, value))

export const accessibilityErrorOf = (value: Json | null): string | null => {
  if (!isJsonObject(value)) {
    return null
  }
  const errors = jsonArrayOf(value['errors'])
  if (errors === null) {
    return null
  }
  const texts: Array<string> = []
  for (const item of errors) {
    if (typeof item === 'string' && item.trim() !== '') {
      texts.push(item.trim())
    }
  }
  return texts.length === 0 ? null : texts.join(' ')
}

const textField = (record: JsonObject, ...keys: ReadonlyArray<string>): string | null => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value !== '') {
      return value
    }
  }
  return null
}

const stringValueOf = (record: JsonObject, ...keys: ReadonlyArray<string>): string | null => {
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) {
      continue
    }
    const value = record[key]
    if (value === null || value === undefined) {
      continue
    }
    if (typeof value === 'string') {
      return value
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value)
    }
  }
  return null
}

const numberField = (record: JsonObject, key: string): number | null => {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

const frameOfRecord = (record: JsonObject): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null => {
  const frame = record['frame']
  if (!isJsonObject(frame)) {
    return null
  }
  const x = numberField(frame, 'x')
  const y = numberField(frame, 'y')
  const width = numberField(frame, 'width')
  const height = numberField(frame, 'height')
  if (x === null || y === null || width === null || height === null || width <= 0 || height <= 0) {
    return null
  }
  return { x, y, width, height }
}

const normalizedFrame = (
  frame: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  width: number,
  height: number,
): AccessibilityElement['frame'] => ({
  x: clampUnit(frame.x / width),
  y: clampUnit(frame.y / height),
  width: clampUnit(frame.width / width),
  height: clampUnit(frame.height / height),
})

export const parseAccessibilitySnapshot = (value: Json | null): AccessibilitySnapshot | null => {
  if (jsonArrayOf(value) !== null) {
    return parseAccessibilityTree(jsonArrayOf(value) ?? [])
  }
  if (!isJsonObject(value)) {
    return null
  }
  const screen = value['screen']
  if (!isJsonObject(screen)) {
    return null
  }
  const width = positiveInteger(screen['width'])
  const height = positiveInteger(screen['height'])
  if (width <= 0 || height <= 0) {
    return null
  }
  const rawElements = jsonArrayOf(value['elements']) ?? []
  const elements: Array<AccessibilityElement> = rawElements.map((element, index) => {
    const record = isJsonObject(element) ? element : {}
    const frame = frameOfRecord(record) ?? { x: 0, y: 0, width: 0, height: 0 }
    const id = textField(record, 'id', 'path') ?? `element-${index}`
    const label = typeof record['label'] === 'string' ? record['label'] : ''
    const role = textField(record, 'role', 'type') ?? ''
    const elementValue = stringValueOf(record, 'value')
    return {
      id,
      label,
      role,
      value: elementValue,
      enabled: typeof record['enabled'] === 'boolean' ? record['enabled'] : true,
      frame: normalizedFrame(frame, width, height),
    }
  })
  return { screen: { width, height }, elements }
}

const parseAccessibilityTree = (roots: ReadonlyArray<Json>): AccessibilitySnapshot | null => {
  let width = 0
  let height = 0
  for (const root of roots) {
    if (!isJsonObject(root)) {
      continue
    }
    const frame = frameOfRecord(root)
    if (frame !== null) {
      width = Math.round(frame.width)
      height = Math.round(frame.height)
      break
    }
  }
  if (width <= 0 || height <= 0) {
    return null
  }
  const elements: Array<AccessibilityElement> = []
  const walk = (node: Json, path: string): void => {
    if (!isJsonObject(node)) {
      return
    }
    const frame = frameOfRecord(node)
    if (frame !== null) {
      const label = textField(node, 'AXLabel', 'label') ?? ''
      const role = textField(node, 'role_description', 'role', 'type') ?? ''
      const elementValue = stringValueOf(node, 'AXValue', 'value')
      if (label !== '' || elementValue !== null || role !== '') {
        elements.push({
          id: textField(node, 'AXUniqueId', 'id') ?? (path === '' ? 'root' : path),
          label,
          role,
          value: elementValue,
          enabled: node['enabled'] !== false,
          frame: normalizedFrame(frame, width, height),
        })
      }
    }
    const children = jsonArrayOf(node['children']) ?? []
    children.forEach((child, index) => {
      walk(child, path === '' ? `${index}` : `${path}/${index}`)
    })
  }
  roots.forEach((root, index) => {
    walk(root, `${index}`)
  })
  return { screen: { width, height }, elements }
}

export const contentSizeTextSize = (raw: string): 'small' | 'default' | 'large' | 'extra-large' => {
  const value = raw.trim().toLowerCase()
  if (value === 'small' || value === 'medium' || value === 'extra-small') {
    return 'small'
  }
  if (value.startsWith('accessibility')) {
    return 'extra-large'
  }
  if (value.startsWith('extra')) {
    return 'large'
  }
  return 'default'
}

export const parseBooleanToggle = (value: Json | null | undefined): boolean | null => {
  if (typeof value === 'boolean') {
    return value
  }
  if (typeof value !== 'string') {
    return null
  }
  const normalized = value.trim().toLowerCase()
  if (normalized === 'on' || normalized === 'true' || normalized === 'enabled' || normalized === '1') {
    return true
  }
  if (normalized === 'off' || normalized === 'false' || normalized === 'disabled' || normalized === '0') {
    return false
  }
  return null
}
