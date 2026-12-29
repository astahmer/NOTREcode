import { readFileSync } from './node-sync.ts'
import { Effect, Queue, Stream } from 'effect'
import type { Cause, Scope } from 'effect'
import { HttpServerResponse } from 'effect/http'
import type { HttpServerRequest } from 'effect/http'
import { DeviceOperationFailed } from '../../src/domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../../src/domain/device-errors.ts'
import type { DeviceHubShape, HubRequest, HubStreamResponse } from '../../src/server/device-hub.ts'
import { isJsonObject, parseJsonLine } from '../../src/server/json.ts'
import type { Json } from '../../src/server/json.ts'
import { buildRequestHeaders, collectResponse, createFakeHubWaiters, jsonResponse, parseBodyJson, readBody, startLoopbackServer } from './fake-hub.ts'
import type { FakeHubRequest, LoopbackRequest, LoopbackResponse } from './fake-hub.ts'
import { connectWebSocket, serveEffectWebSocket } from './loopback-websocket.ts'
import type { LoopbackServerSocket } from './loopback-websocket.ts'

export const FAKE_IOS_DEVICE_ID = '11111111-1111-4111-8111-111111111111'
export const FAKE_IOS_EXTRA_ID = '22222222-2222-4222-8222-222222222222'
const FAKE_IOS_UNAVAILABLE_ID = '33333333-3333-4333-8333-333333333333'
const FAKE_IOS_WATCH_ID = '44444444-4444-4444-8444-444444444444'

const fixtureBytes = (name: string): Buffer => readFileSync(new URL(`./fixtures/ios/${name}`, import.meta.url))

const AVCC_SAMPLE = fixtureBytes('avcc-first-frames.bin')
const STILL_JPEG = fixtureBytes('still.jpg')
const SCREENSHOT_PNG = fixtureBytes('screenshot-1179.png')

interface FakeHubDevice {
  readonly id: string
  readonly name: string
  readonly version: string
  readonly platform: 'ios'
  readonly booted: boolean
  readonly physical: false
  readonly supported: true
}

interface FakeHubConfig {
  readonly width: number
  readonly height: number
  readonly orientation: string
  readonly screenOrientation: string
  readonly deviceOrientation: string
  readonly inputUnavailable: boolean
  readonly keyboardUnavailable: boolean
}

const initialConfig = (): FakeHubConfig => ({
  width: 1180,
  height: 2556,
  orientation: 'portrait',
  screenOrientation: 'portrait',
  deviceOrientation: 'portrait',
  inputUnavailable: false,
  keyboardUnavailable: false,
})

export const fakeSimctlJson = () => ({
  devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-17-5': [
      { udid: FAKE_IOS_DEVICE_ID, name: 'iPhone 15', state: 'Shutdown', isAvailable: true },
      { udid: FAKE_IOS_EXTRA_ID, name: 'iPhone 15 Plus', state: 'Shutdown', isAvailable: true },
      { udid: FAKE_IOS_UNAVAILABLE_ID, name: 'iPhone 15 Pro Max', state: 'Shutdown', isAvailable: false },
    ],
    'com.apple.CoreSimulator.SimRuntime.watchOS-10-5': [{ udid: FAKE_IOS_WATCH_ID, name: 'Apple Watch', state: 'Shutdown', isAvailable: true }],
  },
})

interface FakeHubWsMessage {
  readonly tag: number
  readonly payload: Json | null
  readonly raw: Uint8Array
}

export interface FakeIosHubOptions {
  readonly deviceId?: string
  readonly config?: Partial<FakeHubConfig>
  readonly avccChunkSize?: number
  readonly stillJpeg?: Uint8Array
  readonly screenshotPng?: Uint8Array
  readonly initialHubDevices?: ReadonlyArray<FakeHubDevice>
  readonly initialAppState?: Json
  readonly initialEventLog?: ReadonlyArray<Json>
}

interface HingeReply {
  readonly ok: boolean
  readonly error?: string
}

export interface FakeIosHub {
  readonly baseUrl: string
  readonly deviceId: string
  readonly requests: ReadonlyArray<FakeHubRequest>
  readonly violations: ReadonlyArray<string>
  readonly wsMessages: ReadonlyArray<FakeHubWsMessage>
  readonly openStreamCount: () => number
  readonly wsOpenCount: () => number
  readonly sseCount: () => number
  readonly setConfig: (patch: Partial<FakeHubConfig>) => void
  readonly getConfig: () => FakeHubConfig
  readonly setBootFailure: (error: string | null) => void
  readonly setBootHang: (hang: boolean) => void
  readonly setGridStartFailure: (error: string | null) => void
  readonly setShutdownFailure: (error: string | null) => void
  readonly setScreenshotFailure: (error: string | null) => void
  readonly setScreenshotBody: (bytes: Uint8Array | null) => void
  readonly setAxFailure: (error: string | null) => void
  readonly setHubDeviceBooted: (deviceId: string, booted: boolean) => void
  readonly sendConfigMessage: (config: Partial<FakeHubConfig> & { readonly orientation?: string }) => void
  readonly setHingeReply: (reply: HingeReply) => void
  readonly setWsReject: (reject: boolean) => void
  readonly dropWsSockets: () => void
  readonly sendAppState: (value: Json) => void
  readonly sendEventLogEvent: (event: Json) => void
  readonly endStreams: () => void
  readonly waitForWsMessageCount: (count: number) => Promise<void>
  readonly waitForOpenStreamCount: (count: number) => Promise<void>
  readonly waitForSseCount: (count: number) => Promise<void>
  readonly waitForWsOpenCount: (count: number) => Promise<void>
  readonly waitForWsAttempts: (count: number) => Promise<void>
  readonly waitForRequest: (predicate: (request: FakeHubRequest) => boolean) => Promise<void>
  readonly close: () => Promise<void>
}

const sseHeaders = (response: LoopbackResponse, contentType: string): void => {
  response.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
}

const wsFrame = (tag: number, payload?: Json): Uint8Array => {
  if (payload === undefined) {
    return Uint8Array.of(tag)
  }
  const json = Buffer.from(JSON.stringify(payload), 'utf8')
  const bytes = new Uint8Array(1 + json.length)
  bytes[0] = tag
  bytes.set(json, 1)
  return bytes
}

const deviceValid = (id: string | null, knownDeviceIds: ReadonlySet<string>): boolean => id !== null && id !== 'booted' && knownDeviceIds.has(id)

const defaultHubDevices = (): Array<FakeHubDevice> => [
  {
    id: FAKE_IOS_DEVICE_ID,
    name: 'iPhone 15',
    version: 'iOS 17.5',
    platform: 'ios',
    booted: false,
    physical: false,
    supported: true,
  },
]

export const startFakeIosHub = async (options: FakeIosHubOptions = {}): Promise<FakeIosHub> => {
  const deviceId = options.deviceId ?? FAKE_IOS_DEVICE_ID
  const knownDeviceIds = new Set([FAKE_IOS_DEVICE_ID, FAKE_IOS_EXTRA_ID, FAKE_IOS_UNAVAILABLE_ID, deviceId])
  const requests: Array<FakeHubRequest> = []
  const violations: Array<string> = []
  const wsMessages: Array<FakeHubWsMessage> = []
  const wsSockets = new Set<LoopbackServerSocket>()
  const sseResponses = new Set<LoopbackResponse>()
  const streamResponses = new Map<LoopbackResponse, () => void>()
  let config: FakeHubConfig = { ...initialConfig(), ...(options.config === undefined ? null : options.config) }
  let hubDevices: Array<FakeHubDevice> = options.initialHubDevices === undefined ? defaultHubDevices() : [...options.initialHubDevices]
  let bootFailure: string | null = null
  let bootHang = false
  let gridStartFailure: string | null = null
  let shutdownFailure: string | null = null
  let screenshotFailure: string | null = null
  let screenshotBody: Uint8Array | null = null
  let axFailure: string | null = null
  let hingeReply: HingeReply = { ok: true }
  let wsReject = false
  const initialAppState: Json = options.initialAppState ?? { bundleId: 'com.apple.Preferences', pid: 123, isReactNative: false, label: 'Settings' }
  const initialEventLog: ReadonlyArray<Json> = options.initialEventLog ?? [
    { id: 1, timestamp: '2026-12-28T08:00:00.000Z', kind: 'touch', summary: 'Touch begin at 0.5, 0.5' },
    { id: 2, timestamp: '2026-12-28T08:00:01.000Z', kind: 'button', summary: 'Button home' },
  ]
  const avccChunkSize = options.avccChunkSize ?? 4096
  const stillJpeg = options.stillJpeg ?? STILL_JPEG
  const { notify, waitFor, releaseAll } = createFakeHubWaiters()

  const validate = (method: string, url: URL, body: Json | null, deviceFromRequest: string | null): string | null => {
    const path = url.pathname
    if (method === 'GET' && path === '/api/devices') {
      return null
    }
    if (method === 'POST' && path === '/api/devices/boot') {
      const id = isJsonObject(body) ? body['id'] : null
      return typeof id === 'string' && id !== 'booted' && deviceValid(id, knownDeviceIds) ? null : `boot did not name a known device id: ${path}`
    }
    if (method === 'POST' && (path === '/vendor/serve-sim/grid/api/start' || path === '/vendor/serve-sim/grid/api/shutdown')) {
      const id = isJsonObject(body) ? body['udid'] : null
      return typeof id === 'string' && deviceValid(id, knownDeviceIds) ? null : `grid route did not name a known device: ${path}`
    }
    const helperMatch = /^\/vendor\/serve-sim\/helper\/([^/]+)\/(config|ax|foreground|stream\.avcc|stream\.mjpeg)$/u.exec(path)
    if (method === 'GET' && helperMatch !== null) {
      const id = decodeURIComponent(helperMatch[1] ?? '')
      return deviceValid(id, knownDeviceIds) ? null : `helper route used an unknown device id: ${path}`
    }
    if (path === '/vendor/serve-sim/helper/ws' && deviceValid(deviceFromRequest, knownDeviceIds)) {
      return null
    }
    if (method === 'POST' && path === '/vendor/serve-sim/api/screenshot') {
      return deviceValid(deviceFromRequest, knownDeviceIds) ? null : 'screenshot did not name a known device id'
    }
    if (method === 'GET' && (path === '/vendor/serve-sim/appstate' || path === '/vendor/serve-sim/api/event-log/events')) {
      return deviceValid(deviceFromRequest, knownDeviceIds) ? null : `${path} did not name a known device id`
    }
    return `unexpected request ${method} ${path}${url.search}`
  }

  const handleRequest = async (request: LoopbackRequest, response: LoopbackResponse): Promise<void> => {
    const method = request.method ?? 'GET'
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const query = Object.fromEntries(url.searchParams.entries())
    const bodyBytes = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readBody(request)
    const body = parseBodyJson(bodyBytes)
    let deviceFromRequest: string | null = query['device'] ?? null
    if (deviceFromRequest === null && isJsonObject(body)) {
      const candidate = body['udid'] ?? body['id']
      if (typeof candidate === 'string') {
        deviceFromRequest = candidate
      }
    }
    const helperMatch = /^\/vendor\/serve-sim\/helper\/([^/]+)\/(?:config|ax|foreground|stream\.avcc|stream\.mjpeg)$/u.exec(url.pathname)
    if (helperMatch !== null) {
      deviceFromRequest = decodeURIComponent(helperMatch[1] ?? '')
    }
    const violation = validate(method, url, body, deviceFromRequest)
    if (violation !== null) {
      violations.push(violation)
    }
    requests.push({ method, path: url.pathname, search: url.search, query, body, deviceId: deviceFromRequest })
    notify()
    if (violation !== null) {
      jsonResponse(response, 404, { ok: false, error: violation })
      return
    }
    if (method === 'GET' && url.pathname === '/api/devices') {
      jsonResponse(response, 200, { simulators: hubDevices, emulators: [], errors: [] })
      return
    }
    if (method === 'POST' && url.pathname === '/api/devices/boot') {
      if (bootHang) {
        return
      }
      if (bootFailure !== null) {
        jsonResponse(response, 200, { ok: false, error: bootFailure, errors: [{ message: bootFailure }] })
        return
      }
      const id = isJsonObject(body) && typeof body['id'] === 'string' ? body['id'] : deviceId
      const existing = hubDevices.find(item => item.id === id)
      if (existing === undefined) {
        hubDevices = [...hubDevices, { id, name: 'iPhone 15', version: 'iOS 17.5', platform: 'ios', booted: true, physical: false, supported: true }]
      } else {
        hubDevices = hubDevices.map(item => (item.id === id ? { ...item, booted: true } : item))
      }
      jsonResponse(response, 200, { ok: true, id, errors: [] })
      return
    }
    if (method === 'POST' && url.pathname === '/vendor/serve-sim/grid/api/start') {
      if (gridStartFailure !== null) {
        jsonResponse(response, 500, { ok: false, error: gridStartFailure })
        return
      }
      jsonResponse(response, 200, { ok: true })
      return
    }
    if (method === 'POST' && url.pathname === '/vendor/serve-sim/grid/api/shutdown') {
      if (shutdownFailure !== null) {
        jsonResponse(response, 500, { ok: false, error: shutdownFailure })
        return
      }
      const id = isJsonObject(body) && typeof body['udid'] === 'string' ? body['udid'] : deviceId
      hubDevices = hubDevices.map(item => (item.id === id ? { ...item, booted: false } : item))
      jsonResponse(response, 200, { ok: true })
      return
    }
    const helperRouteMatch = /^\/vendor\/serve-sim\/helper\/([^/]+)\/(config|ax|foreground|stream\.avcc|stream\.mjpeg)$/u.exec(url.pathname)
    if (method === 'GET' && helperRouteMatch !== null) {
      const endpoint = helperRouteMatch[2]
      if (endpoint === 'config') {
        jsonResponse(response, 200, {
          width: config.width,
          height: config.height,
          orientation: config.orientation,
          screenOrientation: config.screenOrientation,
          deviceOrientation: config.deviceOrientation,
          inputUnavailable: config.inputUnavailable,
          keyboardUnavailable: config.keyboardUnavailable,
          screenId: 1,
        })
        return
      }
      if (endpoint === 'ax') {
        if (axFailure !== null) {
          jsonResponse(response, 503, { error: 'ax_unavailable', message: axFailure })
          return
        }
        jsonResponse(response, 200, {
          screen: { width: 390, height: 844 },
          elements: [
            {
              id: 'settings-title',
              path: '0/1',
              label: 'Settings',
              value: null,
              role: 'heading',
              type: 'text',
              enabled: true,
              frame: { x: 39, y: 84.4, width: 312, height: 42.2 },
            },
            {
              id: '',
              path: '0/2',
              label: 'General',
              value: 'open',
              role: 'button',
              type: 'button',
              enabled: false,
              frame: { x: 0, y: 0, width: 390, height: 844 },
            },
          ],
        })
        return
      }
      if (endpoint === 'foreground') {
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ pid: 123, bundleId: 'com.apple.Preferences' }))
        return
      }
      if (endpoint === 'stream.avcc') {
        response.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'no-store',
        })
        let closed = false
        const stop = () => {
          if (!closed) {
            closed = true
            streamResponses.delete(response)
            notify()
          }
        }
        response.on('close', () => {
          stop()
        })
        streamResponses.set(response, () => {
          response.end()
          stop()
        })
        let offset = 0
        const writeNext = () => {
          if (closed || offset >= AVCC_SAMPLE.length) {
            return
          }
          const end = Math.min(AVCC_SAMPLE.length, offset + avccChunkSize)
          response.write(AVCC_SAMPLE.subarray(offset, end))
          offset = end
          if (offset < AVCC_SAMPLE.length) {
            setImmediate(writeNext)
          }
        }
        writeNext()
        notify()
        return
      }
      if (endpoint === 'stream.mjpeg') {
        response.writeHead(200, {
          'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
          'Cache-Control': 'no-store',
        })
        let closed = false
        const stop = () => {
          if (!closed) {
            closed = true
            streamResponses.delete(response)
            notify()
          }
        }
        response.on('close', () => {
          stop()
        })
        streamResponses.set(response, () => {
          response.end()
          stop()
        })
        const header = Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${stillJpeg.length}\r\n\r\n`, 'latin1')
        const trailer = Buffer.from('\r\n', 'latin1')
        response.write(Buffer.concat([header, Buffer.from(stillJpeg), trailer]))
        response.write(Buffer.concat([header, Buffer.from(stillJpeg), trailer]))
        notify()
        return
      }
    }
    if (method === 'POST' && url.pathname === '/vendor/serve-sim/api/screenshot') {
      if (screenshotFailure !== null) {
        jsonResponse(response, 500, { ok: false, error: screenshotFailure })
        return
      }
      const bytes = screenshotBody ?? SCREENSHOT_PNG
      response.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store',
        'Content-Length': String(bytes.length),
      })
      response.end(Buffer.from(bytes))
      return
    }
    if (method === 'GET' && url.pathname === '/vendor/serve-sim/appstate') {
      sseHeaders(response, 'text/event-stream')
      response.write(':\n\n')
      if (initialAppState !== null) {
        response.write(`data: ${JSON.stringify(initialAppState)}\n\n`)
      }
      sseResponses.add(response)
      response.on('close', () => {
        sseResponses.delete(response)
      })
      notify()
      return
    }
    if (method === 'GET' && url.pathname === '/vendor/serve-sim/api/event-log/events') {
      sseHeaders(response, 'text/event-stream')
      response.write(':\n\n')
      response.write(`data: ${JSON.stringify({ events: initialEventLog })}\n\n`)
      sseResponses.add(response)
      response.on('close', () => {
        sseResponses.delete(response)
      })
      notify()
      return
    }
    jsonResponse(response, 404, { ok: false, error: `unhandled ${method} ${url.pathname}` })
  }

  const upgrade = (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const url = new URL(request.url, 'http://127.0.0.1')
      const deviceFromQuery = url.searchParams.get('device')
      const violation = validate('GET', url, null, deviceFromQuery)
      if (violation !== null) {
        violations.push(violation)
        return HttpServerResponse.text('Not Found', { status: 404 })
      }
      requests.push({ method: 'WS', path: url.pathname, search: url.search, query: { device: deviceFromQuery ?? '' }, body: null, deviceId: deviceFromQuery })
      notify()
      if (wsReject) {
        return HttpServerResponse.text('Service Unavailable', { status: 503 })
      }
      return yield* serveEffectWebSocket(request, connection => {
        wsSockets.add(connection)
        notify()
        connection.send(wsFrame(0x83))
        if (config.width > 0 && config.height > 0) {
          connection.send(
            wsFrame(0x82, {
              width: config.width,
              height: config.height,
              orientation: config.orientation,
              screenOrientation: config.screenOrientation,
              deviceOrientation: config.deviceOrientation,
              inputUnavailable: config.inputUnavailable,
              keyboardUnavailable: config.keyboardUnavailable,
            }),
          )
        }
        connection.onMessage(message => {
          if (typeof message === 'string' || message.length === 0) {
            return
          }
          const tag = message[0] ?? 0
          const payload = message.length > 1 ? parseJsonLine(Buffer.from(message.subarray(1)).toString('utf8')) : null
          wsMessages.push({ tag, payload, raw: message })
          notify()
          if (tag === 16 && isJsonObject(payload)) {
            const requestId = payload['requestId'] ?? null
            const reply: Json = hingeReply.error === undefined ? { requestId, ok: hingeReply.ok } : { requestId, ok: hingeReply.ok, error: hingeReply.error }
            connection.send(wsFrame(0x90, reply))
          }
        })
        connection.onClose(() => {
          wsSockets.delete(connection)
          notify()
        })
      })
    })

  const runningServer = await startLoopbackServer({ handler: handleRequest, upgrade })
  const baseUrl = `http://127.0.0.1:${runningServer.port}`

  const broadcastConfig = (next: FakeHubConfig): void => {
    const message = wsFrame(0x82, {
      width: next.width,
      height: next.height,
      orientation: next.orientation,
      screenOrientation: next.screenOrientation,
      deviceOrientation: next.deviceOrientation,
      inputUnavailable: next.inputUnavailable,
      keyboardUnavailable: next.keyboardUnavailable,
    })
    for (const socket of wsSockets) {
      socket.send(message)
    }
  }

  return {
    baseUrl,
    deviceId,
    requests,
    violations,
    wsMessages,
    openStreamCount: () => streamResponses.size,
    wsOpenCount: () => wsSockets.size,
    sseCount: () => sseResponses.size,
    setConfig: patch => {
      config = { ...config, ...patch }
    },
    getConfig: () => config,
    setBootFailure: error => {
      bootFailure = error
    },
    setBootHang: hang => {
      bootHang = hang
    },
    setGridStartFailure: error => {
      gridStartFailure = error
    },
    setShutdownFailure: error => {
      shutdownFailure = error
    },
    setScreenshotFailure: error => {
      screenshotFailure = error
    },
    setScreenshotBody: bytes => {
      screenshotBody = bytes === null ? null : Buffer.from(bytes)
    },
    setAxFailure: error => {
      axFailure = error
    },
    setHubDeviceBooted: (id, booted) => {
      hubDevices = hubDevices.map(item => (item.id === id ? { ...item, booted } : item))
    },
    sendConfigMessage: patch => {
      const next = { ...config, ...patch }
      broadcastConfig(next)
    },
    setHingeReply: reply => {
      hingeReply = reply
    },
    setWsReject: reject => {
      wsReject = reject
    },
    dropWsSockets: () => {
      for (const socket of wsSockets) {
        socket.close(1011)
      }
    },
    sendAppState: value => {
      for (const response of sseResponses) {
        if (!response.writableEnded) {
          response.write(`data: ${JSON.stringify(value)}\n\n`)
        }
      }
      notify()
    },
    sendEventLogEvent: event => {
      for (const response of sseResponses) {
        if (!response.writableEnded) {
          response.write(`data: ${JSON.stringify({ event })}\n\n`)
        }
      }
      notify()
    },
    endStreams: () => {
      for (const end of streamResponses.values()) {
        end()
      }
    },
    waitForWsMessageCount: count => waitFor(() => wsMessages.length >= count),
    waitForOpenStreamCount: count => waitFor(() => streamResponses.size === count),
    waitForSseCount: count => waitFor(() => sseResponses.size >= count),
    waitForWsOpenCount: count => waitFor(() => wsSockets.size >= count),
    waitForWsAttempts: count =>
      waitFor(() => requests.filter(request => request.method === 'WS' && request.path === '/vendor/serve-sim/helper/ws').length >= count),
    waitForRequest: predicate => waitFor(() => requests.some(predicate)),
    close: async () => {
      for (const socket of wsSockets) {
        socket.close(1001)
      }
      wsSockets.clear()
      for (const end of streamResponses.values()) {
        end()
      }
      streamResponses.clear()
      for (const response of sseResponses) {
        response.end()
      }
      sseResponses.clear()
      releaseAll()
      await runningServer.close()
    },
  }
}

const openStreamResponse = (
  baseUrl: string,
  request: HubRequest,
  headers: Readonly<Record<string, string>>,
): Effect.Effect<HubStreamResponse, DeviceCockpitOperationError, Scope.Scope> =>
  Effect.gen(function* () {
    const controller = new AbortController()
    const target = new URL(request.path, baseUrl)
    const payload = request.body === undefined ? undefined : JSON.stringify(request.body)
    const response = yield* Effect.tryPromise({
      try: () =>
        fetch(target, {
          method: request.method,
          headers: buildRequestHeaders(payload, headers, request.headers),
          signal: controller.signal,
          ...(payload === undefined ? null : { body: payload }),
        }),
      catch: error => new DeviceOperationFailed({ message: error instanceof Error ? error.message : String(error) }),
    })
    const queue = yield* Queue.unbounded<Uint8Array, DeviceCockpitOperationError | Cause.Done>()
    const bodyReader = response.body?.getReader()
    const pump = Effect.gen(function* () {
      if (bodyReader === undefined) {
        return
      }
      for (;;) {
        const next = yield* Effect.catch(
          Effect.promise(() => bodyReader.read()),
          () => Effect.succeed(null),
        )
        if (next === null || next.done) {
          break
        }
        if (next.value !== undefined) {
          Queue.offerUnsafe(queue, next.value)
        }
      }
    }).pipe(Effect.ensuring(Effect.sync(() => Queue.endUnsafe(queue))))
    yield* Effect.forkScoped(pump)
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        controller.abort()
        if (bodyReader !== undefined) {
          void bodyReader.cancel().catch(() => undefined)
        }
        Queue.shutdownUnsafe(queue)
      }),
    )

    return {
      status: response.status,
      contentType: response.headers.get('content-type'),
      chunks: Stream.fromQueue(queue),
    }
  })

export const createLoopbackHub = (baseUrl: string, headers: Readonly<Record<string, string>> = {}): DeviceHubShape => ({
  ensureReady: Effect.succeed({ state: 'ready', detail: null }),
  stop: Effect.void,
  statusChanges: Stream.never,
  call: request => collectResponse(baseUrl, request, headers),
  openStream: request => openStreamResponse(baseUrl, request, headers),
  openSocket: (request: { readonly path: string; readonly headers?: Readonly<Record<string, string>> }) =>
    connectWebSocket(request.path, baseUrl, { ...headers, ...(request.headers === undefined ? null : request.headers) }),
})
