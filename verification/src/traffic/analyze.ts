import { ContentHash } from '@notrecode/kernel/hash'
import { Option, Schema } from 'effect'

/**
 * What a recorded browser session says about its own traffic, and the pure rules that turn the recording into a
 * summary. The recorder (`capture.ts`) stores frames and HTTP calls without headers, cookies, bodies or free-text inputs:
 * a frame keeps its operation, its payload sizes, a digest of its input, its shape with the paging values and the
 * template placeholders a string still carries, so a summary can name duplicate polls and unfilled `{threadId}` inputs without keeping what a person typed.
 */

type Direction = 'sent' | 'received'

/** One WebSocket frame, with its payload parsed for the wire fields and discarded: no content is kept. */
export interface TrafficFrame {
  readonly atMs: number
  readonly direction: Direction
  readonly opcode: 'text' | 'binary' | 'other'
  /** UTF-8 bytes of the frame's payload as the browser handed it to DevTools. */
  readonly bytes: number
  readonly page: number
  readonly tag?: string | undefined
  readonly id?: string | undefined
  readonly operation?: string | undefined
  /** A stable hash of the canonical JSON input (never the input itself). */
  readonly inputDigest?: string | undefined
  readonly inputBytes?: number | undefined
  readonly inputKeys?: ReadonlyArray<string> | undefined
  /** The input's top-level keys with each value's kind, and the paging values themselves (`InputShape`). */
  readonly inputShape?: InputShape | undefined
  /** Template tokens such as `{threadId}` a string input still carries verbatim. */
  readonly placeholders?: ReadonlyArray<string> | undefined
  readonly outputBytes?: number | undefined
  readonly outputTag?: string | undefined
  readonly protocol?: number | undefined
  readonly clientKind?: string | undefined
  readonly credit?: number | undefined
  readonly n?: number | undefined
  readonly errorTag?: string | undefined
  readonly cursor?: boolean | undefined
  readonly parseError?: boolean | undefined
}

/** One WebSocket handshake: whether the browser offered permessage-deflate and what the server negotiated. */
export interface TrafficHandshake {
  readonly page: number
  /** The socket's path only: query strings can carry credentials and are never recorded. */
  readonly path: string
  readonly status: number
  readonly offered: string | null
  readonly negotiated: string | null
}

/** One HTTP request seen on the Network domain: path only, with the encoding and wire bytes. */
export interface TrafficHttp {
  readonly atMs: number
  readonly page: number
  readonly method: string
  readonly path: string
  readonly status: number
  readonly mimeType: string
  readonly encoding: string
  readonly wireBytes: number
  readonly failed: boolean
}

/** The artifact `capture.ts` writes as `traffic.json`. */
export interface TrafficCapture {
  readonly version: 1
  readonly startedAt: string
  readonly observedMs: number
  readonly pages: number
  readonly threadTabs: number
  readonly hostPanel: boolean
  readonly handshakes: ReadonlyArray<TrafficHandshake>
  readonly frames: ReadonlyArray<TrafficFrame>
  readonly http: ReadonlyArray<TrafficHttp>
  /** Counts only: a page error's message can carry page content, so only how many happened is kept. */
  readonly pageErrors: number
}

const JsonObject = Schema.Record(Schema.String, Schema.Json)
const JsonArray = Schema.Array(Schema.Json)

const ProtocolOfHello = Schema.Struct({ min: Schema.Number, max: Schema.Number })
const TaggedOutput = Schema.Struct({ _tag: Schema.String })
const ClientKind = Schema.Struct({ kind: Schema.String })
const FrameFields = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  operation: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.Json),
  output: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Json),
  protocol: Schema.optionalKey(Schema.Union([Schema.Number, ProtocolOfHello])),
  client: Schema.optionalKey(ClientKind),
  credit: Schema.optionalKey(Schema.Number),
  n: Schema.optionalKey(Schema.Number),
  cursor: Schema.optionalKey(Schema.String),
})
type FrameFields = typeof FrameFields.Type

const decodeFrameFields = Schema.decodeUnknownOption(FrameFields)
const decodeTagged = Schema.decodeUnknownOption(TaggedOutput)

/** The HAR fields a redacted artifact keeps; the bodies, cookies and headers are left out. */
export const HarDocument = Schema.Struct({
  log: Schema.Struct({
    version: Schema.optionalKey(Schema.String),
    creator: Schema.optionalKey(Schema.Struct({ name: Schema.optionalKey(Schema.String), version: Schema.optionalKey(Schema.String) })),
    entries: Schema.Array(
      Schema.Struct({
        startedDateTime: Schema.String,
        time: Schema.Number,
        request: Schema.Struct({
          method: Schema.String,
          url: Schema.String,
          httpVersion: Schema.optionalKey(Schema.String),
          headers: Schema.optionalKey(Schema.Array(Schema.Unknown)),
          cookies: Schema.optionalKey(Schema.Array(Schema.Unknown)),
          queryString: Schema.optionalKey(Schema.Array(Schema.Unknown)),
          bodySize: Schema.optionalKey(Schema.Number),
          postData: Schema.optionalKey(
            Schema.Struct({
              mimeType: Schema.optionalKey(Schema.String),
              text: Schema.optionalKey(Schema.String),
            }),
          ),
        }),
        response: Schema.Struct({
          status: Schema.Number,
          statusText: Schema.optionalKey(Schema.String),
          httpVersion: Schema.optionalKey(Schema.String),
          headers: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String }))),
          cookies: Schema.optionalKey(Schema.Array(Schema.Unknown)),
          content: Schema.optionalKey(
            Schema.Struct({
              size: Schema.optionalKey(Schema.Number),
              mimeType: Schema.optionalKey(Schema.String),
              text: Schema.optionalKey(Schema.String),
              encoding: Schema.optionalKey(Schema.String),
            }),
          ),
          bodySize: Schema.optionalKey(Schema.Number),
        }),
        timings: Schema.optionalKey(
          Schema.Struct({ blocked: Schema.optionalKey(Schema.Number), wait: Schema.optionalKey(Schema.Number), receive: Schema.optionalKey(Schema.Number) }),
        ),
      }),
    ),
  }),
})
export type HarDocument = typeof HarDocument.Type

/** The HAR this tool writes: the same log shape with every value that can carry content or credentials removed. */
interface RedactedHar {
  readonly log: {
    readonly version: string
    readonly entries: ReadonlyArray<{
      readonly startedDateTime: string
      readonly time: number
      readonly timings: { readonly blocked: number; readonly wait: number; readonly receive: number }
      readonly request: {
        readonly method: string
        readonly url: string
        readonly httpVersion: string
        readonly headers: ReadonlyArray<never>
        readonly cookies: ReadonlyArray<never>
        readonly queryString: ReadonlyArray<never>
        readonly headersSize: -1
        readonly bodySize: number
        readonly postData?: { readonly mimeType: string; readonly text: string; readonly _bodyBytes: number }
      }
      readonly response: {
        readonly status: number
        readonly statusText: string
        readonly httpVersion: string
        readonly headers: ReadonlyArray<never>
        readonly cookies: ReadonlyArray<never>
        readonly content: { readonly size: number; readonly mimeType: string }
        readonly redirectURL: ''
        readonly headersSize: -1
        readonly bodySize: number
        readonly _contentEncoding: string | undefined
      }
    }>
  }
}

const encoder = new TextEncoder()

const textBytes = (text: string) => encoder.encode(text).byteLength

const isJsonObject = Schema.is(JsonObject)
const isJsonArray = Schema.is(JsonArray)
const isString = Schema.is(Schema.String)
const isNumber = Schema.is(Schema.Number)
const isBoolean = Schema.is(Schema.Boolean)

/** A stable digest of a JSON value, with object keys sorted so two equal inputs always hash the same. */
const digestInput = (input: Schema.Json): string => ContentHash.long(canonicalJson(input))

const canonicalJson = (value: Schema.Json): string => {
  if (value === null) return 'null'
  if (isString(value) || isNumber(value) || isBoolean(value)) return JSON.stringify(value)
  if (isJsonArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isJsonObject(value))
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`)
      .join(',')}}`

  return 'null'
}

const placeholderToken = /^\{[A-Za-z][A-Za-z0-9_.-]*\}$/u

const collectPlaceholders = (value: Schema.Json, found: Set<string> = new Set()): ReadonlyArray<string> => {
  if (isString(value)) {
    if (placeholderToken.test(value)) found.add(value)
  } else if (isJsonArray(value)) {
    for (const item of value) collectPlaceholders(item, found)
  } else if (isJsonObject(value)) {
    for (const item of Object.values(value)) collectPlaceholders(item, found)
  }

  return [...found].sort()
}

const topLevelKeys = (value: Schema.Json): ReadonlyArray<string> => (isJsonObject(value) ? Object.keys(value).sort() : [])

/**
 * An input as its keys and each value's kind (`string`, `number`, `boolean`, `null`, `object`, `array:<length>`), with
 * the paging values kept so a summary can tell a first page from the next: `limit` as its number, `cursor` as null or
 * its kind and length (a cursor is opaque and may encode content), `view` when it is a short token. No other value, so
 * no free text and no secret, and at most `inputShapeKeys` keys.
 */
type InputShape = Readonly<Record<string, string | number | null>>

const inputShapeKeys = 24
const viewToken = /^[A-Za-z0-9_.:-]{1,40}$/u

const kindOf = (value: Schema.Json): string => {
  if (value === null) return 'null'
  if (isJsonArray(value)) return `array:${value.length}`
  if (isJsonObject(value)) return 'object'
  return typeof value
}

const pagingValue = (key: string, value: Schema.Json): string | number | null => {
  if (key === 'limit' && isNumber(value)) return value
  if (key === 'cursor' && value === null) return null
  if (key === 'cursor' && isString(value)) return `string:${value.length}`
  if (key === 'cursor' && isNumber(value)) return value
  if (key === 'view' && isString(value) && viewToken.test(value)) return value
  return kindOf(value)
}

const inputShapeOf = (value: Schema.Json): InputShape | undefined =>
  isJsonObject(value)
    ? Object.fromEntries(
        topLevelKeys(value)
          .slice(0, inputShapeKeys)
          .map(key => [key, pagingValue(key, value[key] ?? null)]),
      )
    : undefined

const tagOfValue = (value: Schema.Json | undefined): string | undefined =>
  value === undefined ? undefined : Option.getOrUndefined(Option.map(decodeTagged(value), decoded => decoded._tag))

const base64Bytes = (payload: string): number => {
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding)
}

/**
 * Redacts a Playwright HAR: keeps timings, sizes, statuses, paths with their query replaced by a short hash, and the
 * response's content-encoding name only. No header, cookie, query value, request body or response body survives.
 */
const redactHar = (har: HarDocument): RedactedHar => ({
  log: {
    version: har.log.version ?? '1.2',
    entries: har.log.entries.map(entry => {
      const url = new URL(entry.request.url)
      const search = url.search === '' ? '' : `?q=${ContentHash.long(url.search).slice(0, 12)}`
      const requestText = entry.request.postData?.text
      const encoding = entry.response.headers?.find(header => header.name.toLowerCase() === 'content-encoding')?.value

      return {
        startedDateTime: entry.startedDateTime,
        time: entry.time,
        timings: {
          blocked: entry.timings?.blocked ?? -1,
          wait: entry.timings?.wait ?? -1,
          receive: entry.timings?.receive ?? -1,
        },
        request: {
          method: entry.request.method,
          url: `${url.origin}${url.pathname}${search}`,
          httpVersion: entry.request.httpVersion ?? '',
          headers: [],
          cookies: [],
          queryString: [],
          headersSize: -1,
          bodySize: entry.request.bodySize ?? 0,
          ...(requestText === undefined
            ? {}
            : { postData: { mimeType: entry.request.postData?.mimeType ?? '', text: ContentHash.long(requestText), _bodyBytes: textBytes(requestText) } }),
        },
        response: {
          status: entry.response.status,
          statusText: entry.response.statusText ?? '',
          httpVersion: entry.response.httpVersion ?? '',
          headers: [],
          cookies: [],
          content: { size: entry.response.content?.size ?? 0, mimeType: entry.response.content?.mimeType ?? '' },
          redirectURL: '',
          headersSize: -1,
          bodySize: entry.response.bodySize ?? 0,
          _contentEncoding: encoding === undefined ? undefined : encoding.toLowerCase(),
        },
      }
    }),
  },
})

const tagOf = (fields: FrameFields): string | undefined => fields._tag
const idOf = (fields: FrameFields): string | undefined => fields.id
const protocolOf = (fields: FrameFields): number | undefined => {
  const protocol = fields.protocol

  return protocol === undefined || Schema.is(Schema.Number)(protocol) ? protocol : protocol.max
}
const outputBytesOf = (output: Schema.Json | undefined): number | undefined => (output === undefined ? undefined : textBytes(canonicalJson(output)))

const sentFrame = (
  raw: { readonly atMs: number; readonly page: number; readonly bytes: number; readonly direction: Direction },
  fields: FrameFields,
): TrafficFrame => {
  const base = { atMs: raw.atMs, page: raw.page, direction: raw.direction, opcode: 'text' as const, bytes: raw.bytes }
  const tag = tagOf(fields)
  const id = idOf(fields)
  if ((tag === 'Invoke' || tag === 'Stream') && fields.operation !== undefined && fields.input !== undefined) {
    const placeholders = collectPlaceholders(fields.input)

    return {
      ...base,
      tag,
      id,
      operation: fields.operation,
      inputDigest: digestInput(fields.input),
      inputBytes: textBytes(canonicalJson(fields.input)),
      inputKeys: topLevelKeys(fields.input),
      inputShape: inputShapeOf(fields.input),
      ...(placeholders.length === 0 ? {} : { placeholders }),
      ...(fields.cursor === undefined ? {} : { cursor: true }),
      ...(fields.credit === undefined ? {} : { credit: fields.credit }),
    }
  }
  if (tag === 'Hello') {
    const protocol = protocolOf(fields)

    return { ...base, tag, clientKind: fields.client?.kind, ...(protocol === undefined ? {} : { protocol }) }
  }

  return {
    ...base,
    tag,
    id,
    ...(tag === 'Credit' && fields.n !== undefined ? { n: fields.n } : {}),
  }
}

const receivedFrame = (
  raw: { readonly atMs: number; readonly page: number; readonly bytes: number; readonly direction: Direction },
  fields: FrameFields,
): TrafficFrame => {
  const base = { atMs: raw.atMs, page: raw.page, direction: raw.direction, opcode: 'text' as const, bytes: raw.bytes }
  const tag = tagOf(fields)
  const id = idOf(fields)
  if (tag === 'Result' || tag === 'Element') {
    const output = fields.output ?? null

    return { ...base, tag, id, outputBytes: outputBytesOf(output), outputTag: tagOfValue(output) }
  }
  if (tag === 'Failure') return { ...base, tag, id, errorTag: tagOfValue(fields.error) }
  if (tag === 'Welcome') {
    const protocol = protocolOf(fields)

    return { ...base, tag, ...(protocol === undefined ? {} : { protocol }) }
  }

  return { ...base, tag, id }
}

/**
 * Classifies one WebSocket frame from DevTools' payload text into the metadata the summary reads. The payload is
 * decoded through the JSON Schema here, once, and never leaves this function: a Hello loses its token, an Invoke
 * keeps its operation, sizes, digest and template placeholders only, and a response keeps its size and inner tag only.
 */
const classifyFrame = (raw: {
  readonly atMs: number
  readonly direction: Direction
  readonly opcode: number
  readonly payload: string
  readonly page: number
}): TrafficFrame => {
  const base = { atMs: raw.atMs, direction: raw.direction, page: raw.page } as const
  if (raw.opcode === 2) return { ...base, opcode: 'binary', bytes: base64Bytes(raw.payload) }
  if (raw.opcode !== 1) return { ...base, opcode: 'other', bytes: raw.payload.length }
  const bytes = textBytes(raw.payload)
  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))(raw.payload)
  if (Option.isNone(parsed)) return { ...base, opcode: 'text', bytes, parseError: true }
  const tagged = decodeFrameFields(parsed.value)
  if (Option.isNone(tagged)) return { ...base, opcode: 'text', bytes, parseError: true }

  const meta = { atMs: raw.atMs, page: raw.page, bytes, direction: raw.direction }

  return raw.direction === 'sent' ? sentFrame(meta, tagged.value) : receivedFrame(meta, tagged.value)
}

interface OperationTraffic {
  readonly operation: string
  readonly calls: number
  readonly perMinute: number
  readonly inputUnique: number
  readonly duplicates: number
  readonly sentBytes: number
  readonly receivedBytes: number
  readonly totalBytes: number
  readonly p50FrameBytes: number
  readonly maxFrameBytes: number
  readonly medianIntervalMs: number | null
  readonly cancels: number
  readonly cancelsBeforeResult: number
  readonly placeholders: number
  readonly streamsOpened: number
  readonly streamsOpenAtEnd: number
  readonly streamElements: number
  readonly streamElementBytes: number
}

interface StreamTraffic {
  readonly operation: string
  readonly inputDigest: string
  readonly startedAtMs: number
  readonly endedAtMs: number | null
  readonly elements: number
  readonly elementBytes: number
  readonly cancelled: boolean
  readonly completed: boolean
}

export interface TrafficAnalysis {
  readonly windowSeconds: number
  readonly frames: {
    readonly sent: number
    readonly received: number
    readonly sentBytes: number
    readonly receivedBytes: number
    readonly text: number
    readonly binary: number
    readonly parseErrors: number
  }
  readonly ws: {
    readonly handshakes: number
    readonly offered: ReadonlyArray<string>
    readonly negotiated: ReadonlyArray<string>
    readonly compressionNegotiated: boolean
  }
  readonly http: {
    readonly requests: number
    readonly failed: number
    readonly wireBytes: number
    readonly byEncoding: Readonly<Record<string, number>>
    readonly topPaths: ReadonlyArray<{ readonly path: string; readonly requests: number; readonly wireBytes: number; readonly encoding: string }>
  }
  readonly operations: ReadonlyArray<OperationTraffic>
  readonly streams: ReadonlyArray<StreamTraffic>
  readonly unfilled: ReadonlyArray<{ readonly operation: string; readonly placeholders: ReadonlyArray<string>; readonly calls: number }>
  readonly cancels: {
    readonly total: number
    readonly beforeResult: number
  }
}

const percentile = (values: ReadonlyArray<number>, fraction: number): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)

  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ?? 0
}

const medianOf = (values: ReadonlyArray<number>): number | null => {
  if (values.length === 0) return null
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)

  return sorted.length % 2 === 0 ? Math.round(((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2) : (sorted[middle] ?? 0)
}

const modeOf = (values: ReadonlyArray<string>): string => {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)

  return [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] ?? ''
}

/**
 * Summarizes a capture: per-operation call rate, logical bytes, duplicate inputs, cancels, stream elements, unfilled
 * placeholders, HTTP encodings and whether permessage-deflate was negotiated. Pure: takes the decoded artifact.
 */
const analyzeTraffic = (capture: TrafficCapture): TrafficAnalysis => {
  const frames = [...capture.frames].sort((left, right) => left.atMs - right.atMs)
  const windowMs = Math.max(capture.observedMs, frames.at(-1)?.atMs ?? 0, 1)
  const minutes = windowMs / 60_000

  interface Pending {
    readonly operation: string
    readonly startedAtMs: number
    readonly stream: boolean
    readonly inputDigest: string
    answered: boolean
    elements: number
    elementBytes: number
    endedAtMs: number | null
    completed: boolean
    cancelled: boolean
  }

  interface Working {
    calls: number
    inputDigests: Set<string>
    sentBytes: number
    receivedBytes: number
    frameTimes: number[]
    frameSizes: number[]
    cancels: number
    cancelsBeforeResult: number
    placeholderCalls: number
    placeholderTokens: Set<string>
    streamsOpened: number
    streamsOpenAtEnd: number
    streamElements: number
    streamElementBytes: number
  }

  const working = new Map<string, Working>()
  const of = (operation: string): Working => {
    const found = working.get(operation)
    if (found !== undefined) return found
    const created: Working = {
      calls: 0,
      inputDigests: new Set(),
      sentBytes: 0,
      receivedBytes: 0,
      frameTimes: [],
      frameSizes: [],
      cancels: 0,
      cancelsBeforeResult: 0,
      placeholderCalls: 0,
      placeholderTokens: new Set(),
      streamsOpened: 0,
      streamsOpenAtEnd: 0,
      streamElements: 0,
      streamElementBytes: 0,
    }
    working.set(operation, created)

    return created
  }

  const pending = new Map<string, Pending>()
  let sent = 0
  let received = 0
  let sentBytes = 0
  let receivedBytes = 0
  let text = 0
  let binary = 0
  let parseErrors = 0
  let cancels = 0
  let cancelsBeforeResult = 0

  for (const frame of frames) {
    if (frame.opcode === 'binary') binary += 1
    else text += 1
    if (frame.parseError === true) parseErrors += 1
    if (frame.direction === 'sent') {
      sent += 1
      sentBytes += frame.bytes
      if (frame.tag === 'Cancel' && frame.id !== undefined) {
        cancels += 1
        const open = pending.get(frame.id)
        if (open !== undefined) {
          const stats = of(open.operation)
          stats.cancels += 1
          open.cancelled = true
          if (!open.answered) {
            cancelsBeforeResult += 1
            stats.cancelsBeforeResult += 1
          }
        }
      } else if (frame.operation !== undefined && frame.id !== undefined) {
        const stats = of(frame.operation)
        const stream = frame.tag === 'Stream'
        stats.calls += 1
        stats.sentBytes += frame.bytes
        stats.frameTimes.push(frame.atMs)
        stats.frameSizes.push(frame.bytes)
        if (frame.inputDigest !== undefined) stats.inputDigests.add(frame.inputDigest)
        if ((frame.placeholders?.length ?? 0) > 0) {
          stats.placeholderCalls += 1
          for (const token of frame.placeholders ?? []) stats.placeholderTokens.add(token)
        }
        if (stream) stats.streamsOpened += 1
        const entry: Pending = {
          operation: frame.operation,
          startedAtMs: frame.atMs,
          stream,
          inputDigest: frame.inputDigest ?? '',
          answered: false,
          elements: 0,
          elementBytes: 0,
          endedAtMs: null,
          completed: false,
          cancelled: false,
        }
        pending.set(frame.id, entry)
      }
    } else {
      received += 1
      receivedBytes += frame.bytes
      if (frame.id === undefined) continue
      const open = pending.get(frame.id)
      if (open === undefined) continue
      const stats = of(open.operation)
      if (frame.tag === 'Result' || frame.tag === 'Element' || frame.tag === 'Failure' || frame.tag === 'Complete' || frame.tag === 'Lagged') {
        open.answered = true
        stats.receivedBytes += frame.bytes
      }
      if (frame.tag === 'Element') {
        open.elements += 1
        open.elementBytes += frame.bytes
        stats.streamElements += 1
        stats.streamElementBytes += frame.bytes
      }
      if (frame.tag === 'Complete' || frame.tag === 'Failure') {
        open.endedAtMs = frame.atMs
        open.completed = frame.tag === 'Complete'
      }
    }
  }

  for (const open of pending.values()) {
    if (!open.stream || open.endedAtMs !== null) continue
    of(open.operation).streamsOpenAtEnd += 1
  }

  const streamRows: Array<StreamTraffic> = []
  for (const open of pending.values()) {
    if (!open.stream) continue
    streamRows.push({
      operation: open.operation,
      inputDigest: open.inputDigest,
      startedAtMs: open.startedAtMs,
      endedAtMs: open.endedAtMs,
      elements: open.elements,
      elementBytes: open.elementBytes,
      cancelled: open.cancelled,
      completed: open.completed,
    })
  }

  const operations: Array<OperationTraffic> = [...working.entries()]
    .map(([operation, stats]) => {
      const intervals = stats.frameTimes.slice(1).map((at, index) => at - (stats.frameTimes[index] ?? at))
      const calls = stats.calls

      return {
        operation,
        calls,
        perMinute: Math.round((calls / Math.max(minutes, 1 / 60_000)) * 10) / 10,
        inputUnique: stats.inputDigests.size,
        duplicates: Math.max(0, calls - stats.inputDigests.size),
        sentBytes: stats.sentBytes,
        receivedBytes: stats.receivedBytes,
        totalBytes: stats.sentBytes + stats.receivedBytes,
        p50FrameBytes: Math.round(percentile(stats.frameSizes, 0.5)),
        maxFrameBytes: Math.max(0, ...stats.frameSizes),
        medianIntervalMs: medianOf(intervals),
        cancels: stats.cancels,
        cancelsBeforeResult: stats.cancelsBeforeResult,
        placeholders: stats.placeholderCalls,
        streamsOpened: stats.streamsOpened,
        streamsOpenAtEnd: stats.streamsOpenAtEnd,
        streamElements: stats.streamElements,
        streamElementBytes: stats.streamElementBytes,
      }
    })
    .sort((left, right) => right.totalBytes - left.totalBytes || right.calls - left.calls || left.operation.localeCompare(right.operation))

  const unfilled = [...working.entries()]
    .filter(([, stats]) => stats.placeholderCalls > 0)
    .map(([operation, stats]) => ({ operation, placeholders: [...stats.placeholderTokens].sort(), calls: stats.placeholderCalls }))
    .sort((left, right) => left.operation.localeCompare(right.operation))

  const byEncoding: Record<string, number> = {}
  const pathRows = new Map<string, { requests: number; wireBytes: number; encodings: string[] }>()
  for (const entry of capture.http) {
    const encoding = (entry.encoding === '' ? 'identity' : entry.encoding).toLowerCase()
    byEncoding[encoding] = (byEncoding[encoding] ?? 0) + entry.wireBytes
    const row = pathRows.get(entry.path) ?? { requests: 0, wireBytes: 0, encodings: [] }
    row.requests += 1
    row.wireBytes += entry.wireBytes
    row.encodings.push(encoding)
    pathRows.set(entry.path, row)
  }
  const topPaths = [...pathRows.entries()]
    .map(([path, row]) => ({ path, requests: row.requests, wireBytes: row.wireBytes, encoding: modeOf(row.encodings) }))
    .sort((left, right) => right.wireBytes - left.wireBytes || right.requests - left.requests)
    .slice(0, 12)

  const offered = [...new Set(capture.handshakes.map(handshake => handshake.offered).filter((value): value is string => value !== null && value !== ''))]
  const negotiated = [...new Set(capture.handshakes.map(handshake => handshake.negotiated).filter((value): value is string => value !== null && value !== ''))]

  return {
    windowSeconds: Math.round(windowMs / 100) / 10,
    frames: { sent, received, sentBytes, receivedBytes, text, binary, parseErrors },
    ws: {
      handshakes: capture.handshakes.length,
      offered,
      negotiated,
      compressionNegotiated: negotiated.some(value => /permessage-deflate/iu.test(value)),
    },
    http: {
      requests: capture.http.length,
      failed: capture.http.filter(entry => entry.failed).length,
      wireBytes: capture.http.reduce((sum, entry) => sum + entry.wireBytes, 0),
      byEncoding,
      topPaths,
    },
    operations,
    streams: streamRows,
    unfilled,
    cancels: { total: cancels, beforeResult: cancelsBeforeResult },
  }
}

const kb = (bytes: number): string => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} kB`)

/** The markdown summary written beside the artifact: numbers, no payloads. */
const renderTrafficSummary = (
  analysis: TrafficAnalysis,
  capture: Pick<TrafficCapture, 'startedAt' | 'pages' | 'threadTabs' | 'hostPanel' | 'pageErrors'>,
): string => {
  const lines: string[] = []
  lines.push('# Web traffic capture', '')
  lines.push(`- started: ${capture.startedAt}`)
  lines.push(
    `- window: ${analysis.windowSeconds} s, ${capture.pages} tab(s), ${capture.threadTabs} thread tab(s), host panel ${capture.hostPanel ? 'open' : 'not opened'}`,
  )
  lines.push(`- page errors: ${capture.pageErrors}`)
  lines.push('')
  lines.push('## WebSocket', '')
  lines.push(
    `- frames: ${analysis.frames.sent} sent, ${analysis.frames.received} received (${analysis.frames.text} text, ${analysis.frames.binary} binary, ${analysis.frames.parseErrors} unparsed)`,
  )
  lines.push(`- logical payload bytes: ${kb(analysis.frames.sentBytes)} sent, ${kb(analysis.frames.receivedBytes)} received`)
  lines.push(
    `- permessage-deflate: ${analysis.ws.compressionNegotiated ? 'negotiated' : 'NOT negotiated'} (offered: ${analysis.ws.offered.join(', ') || 'none'}; response: ${analysis.ws.negotiated.join(', ') || 'none'})`,
  )
  lines.push(`- cancels: ${analysis.cancels.total} sent, ${analysis.cancels.beforeResult} before any result`)
  lines.push('')
  lines.push('## HTTP', '')
  lines.push(`- requests: ${analysis.http.requests} (${analysis.http.failed} failed), wire bytes ${kb(analysis.http.wireBytes)}`)
  lines.push(
    `- content-encoding: ${
      Object.entries(analysis.http.byEncoding)
        .map(([name, bytes]) => `${name} ${kb(bytes)}`)
        .join(', ') || 'none'
    }`,
  )
  if (analysis.http.topPaths.length > 0) {
    lines.push('', '| path | requests | wire | encoding |', '| --- | ---: | ---: | --- |')
    for (const row of analysis.http.topPaths) lines.push(`| \`${row.path}\` | ${row.requests} | ${kb(row.wireBytes)} | ${row.encoding} |`)
  }
  lines.push('')
  lines.push('## Operations', '')
  if (analysis.operations.length === 0) lines.push('No operation frames were recorded.')
  else {
    lines.push(
      '| operation | calls | /min | unique | dup | sent | received | p50 frame | max frame | cancel | cancel<result | placeholders |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    )
    for (const row of analysis.operations)
      lines.push(
        `| \`${row.operation}\` | ${row.calls} | ${row.perMinute} | ${row.inputUnique} | ${row.duplicates} | ${kb(row.sentBytes)} | ${kb(row.receivedBytes)} | ${row.p50FrameBytes} B | ${row.maxFrameBytes} B | ${row.cancels} | ${row.cancelsBeforeResult} | ${row.placeholders} |`,
      )
  }
  if (analysis.streams.length > 0) {
    lines.push(
      '',
      '## Subscriptions',
      '',
      '| operation | input | opened at | ended at | elements | element bytes | ended |',
      '| --- | --- | ---: | ---: | ---: | ---: | --- |',
    )
    for (const stream of analysis.streams)
      lines.push(
        `| \`${stream.operation}\` | ${stream.inputDigest} | ${Math.round(stream.startedAtMs)} ms | ${stream.endedAtMs === null ? 'still open' : `${Math.round(stream.endedAtMs)} ms`} | ${stream.elements} | ${kb(stream.elementBytes)} | ${stream.cancelled ? 'cancelled' : stream.completed ? 'complete' : 'open'} |`,
      )
  }
  if (analysis.unfilled.length > 0) {
    lines.push('', '## Unfilled placeholders', '')
    for (const row of analysis.unfilled) lines.push(`- \`${row.operation}\`: ${row.calls} call(s) sent ${row.placeholders.join(', ')} verbatim`)
  }
  lines.push('')
  lines.push(
    'WebSocket payload bytes are the logical frame sizes DevTools reports (after any permessage-deflate inflation); compression is read from the handshake response header. No headers, cookies, query values or response bodies are stored; a request input is kept only as its keys, the kinds of its values and its `limit`, `cursor` and `view`.',
  )
  lines.push('')

  return lines.join('\n')
}

/** The traffic analyzer's one namespace: frame parsing, HAR redaction, analysis and its summary renderers. */
export class WebTraffic {
  static readonly classifyFrame = classifyFrame
  static readonly redactHar = redactHar
  static readonly analyze = analyzeTraffic
  static readonly renderSummary = renderTrafficSummary
  static readonly summaryJson = (analysis: TrafficAnalysis): string => `${JSON.stringify(analysis, null, 2)}\n`
}
