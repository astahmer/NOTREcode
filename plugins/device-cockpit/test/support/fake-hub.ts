import * as NodeHttpServerRequest from '@effect/platform-node/NodeHttpServerRequest'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Deferred, Duration, Effect, Fiber } from 'effect'
import type { Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { DeviceOperationFailed } from '../../src/domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../../src/domain/device-errors.ts'
import type { HubRequest, HubResponse } from '../../src/server/device-hub.ts'
import { parseJsonLine } from '../../src/server/json.ts'
import type { Json } from '../../src/server/json.ts'

type HeadersRecord = Readonly<Record<string, string | ReadonlyArray<string> | undefined>>

export interface LoopbackRequest {
  readonly method?: string
  readonly url?: string
  readonly headers: HeadersRecord
  setEncoding(encoding: string): void
  resume(): void
  on(event: string, listener: (...args: ReadonlyArray<unknown>) => void): void
  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array | string>
}

export interface LoopbackResponse {
  statusCode: number
  readonly headersSent: boolean
  readonly writableEnded: boolean
  readonly destroyed: boolean
  writeHead(statusCode: number, headers?: Readonly<Record<string, string | number | ReadonlyArray<string>>>): void
  setHeader(name: string, value: string | number | ReadonlyArray<string>): void
  write(chunk: Uint8Array | string): boolean
  end(chunk?: Uint8Array | string, callback?: () => void): void
  on(event: string, listener: (...args: ReadonlyArray<unknown>) => void): void
  once(event: string, listener: (...args: ReadonlyArray<unknown>) => void): void
  off(event: string, listener: (...args: ReadonlyArray<unknown>) => void): void
}

export interface FakeHubRequest {
  readonly method: string
  readonly path: string
  readonly search: string
  readonly query: Readonly<Record<string, string>>
  readonly body: Json | null
  readonly deviceId: string | null
}

export const jsonResponse = <T>(response: LoopbackResponse, status: number, value: T): void => {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8')
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(bytes.length),
  })
  response.end(bytes)
}

export const readBody = async (request: LoopbackRequest): Promise<Buffer> => {
  const chunks: Array<Buffer> = []
  for await (const raw of request) {
    chunks.push(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw)))
  }
  return Buffer.concat(chunks)
}

export const parseBodyJson = (bytes: Buffer): Json | null => (bytes.length === 0 ? null : parseJsonLine(bytes.toString('utf8')))

export const buildRequestHeaders = (
  payload: string | undefined,
  headers: Readonly<Record<string, string>> | undefined,
  extra: Readonly<Record<string, string>> | undefined,
) => {
  const result: Record<string, string> = {}
  if (payload !== undefined) {
    result['Content-Type'] = 'application/json'
    result['Content-Length'] = String(Buffer.byteLength(payload))
  }
  Object.assign(result, headers, extra ?? {})
  return result
}

export const collectResponse = (
  baseUrl: string,
  request: HubRequest,
  headers: Readonly<Record<string, string>> = {},
): Effect.Effect<HubResponse, DeviceCockpitOperationError> =>
  Effect.acquireUseRelease(
    Effect.sync(() => new AbortController()),
    controller =>
      Effect.tryPromise({
        try: async () => {
          const target = new URL(request.path, baseUrl)
          const payload = request.body === undefined ? undefined : JSON.stringify(request.body)
          const response = await fetch(target, {
            method: request.method,
            headers: buildRequestHeaders(payload, headers, request.headers),
            signal: controller.signal,
            ...(payload === undefined ? null : { body: payload }),
          })
          return {
            status: response.status,
            contentType: response.headers.get('content-type'),
            body: new Uint8Array(await response.arrayBuffer()),
          }
        },
        catch: error => new DeviceOperationFailed({ message: error instanceof Error ? error.message : String(error) }),
      }),
    controller =>
      Effect.sync(() => {
        controller.abort()
      }),
  )

export interface LoopbackServerOptions {
  readonly handler: (request: LoopbackRequest, response: LoopbackResponse) => void | Promise<void>
  readonly upgrade?: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, Scope.Scope>
}

export interface LoopbackServer {
  readonly port: number
  readonly close: () => Promise<void>
}

/**
 * A real loopback HTTP server run on `makeNodeHttpServer`, bridging each request to the Node-style handler the fake
 * hubs and daemons are written against. The raw response owns streaming writes; the Effect handler only waits for it
 * to finish or the client to leave.
 */
export const startLoopbackServer = (options: LoopbackServerOptions): Promise<LoopbackServer> => {
  const started = Deferred.makeUnsafe<{ readonly port: number }>()
  const stop = Deferred.makeUnsafe<void>()
  const app = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.headers.upgrade?.toLowerCase() === 'websocket') {
      if (options.upgrade === undefined) {
        return HttpServerResponse.text('Not Found', { status: 404 })
      }
      return yield* options.upgrade(request)
    }
    // SAFETY: makeNodeHttpServer runs an HTTP/1 listener, so the union's HTTP/2 member never appears here.
    const nodeRequest = NodeHttpServerRequest.toIncomingMessage(request) as LoopbackRequest
    // SAFETY: makeNodeHttpServer runs an HTTP/1 listener, so the union's HTTP/2 member never appears here.
    const nodeResponse = NodeHttpServerRequest.toServerResponse(request) as LoopbackResponse
    yield* Effect.tryPromise({
      try: async () => {
        await options.handler(nodeRequest, nodeResponse)
      },
      catch: error => error,
    }).pipe(
      Effect.catch(error =>
        Effect.sync(() => {
          if (!nodeResponse.headersSent) {
            jsonResponse(nodeResponse, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
          } else if (!nodeResponse.writableEnded) {
            nodeResponse.end()
          }
        }),
      ),
    )
    yield* Effect.callback<void>(resume => {
      if (nodeResponse.writableEnded || nodeResponse.destroyed) {
        resume(Effect.void)
        return Effect.void
      }
      const done = () => resume(Effect.void)
      nodeResponse.once('finish', done)
      nodeResponse.once('close', done)
      return Effect.sync(() => {
        nodeResponse.off('finish', done)
        nodeResponse.off('close', done)
      })
    })

    return HttpServerResponse.empty()
  }).pipe(Effect.interruptible)

  const fiber = Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* makeNodeHttpServer({
          port: 0,
          host: '127.0.0.1',
          websocket: { clientTracking: false },
          gracefulShutdownTimeout: Duration.millis(100),
        })
        yield* server.serve(app)
        const port = Number(new URL(HttpServer.formatAddress(server.address)).port)
        yield* Deferred.succeed(started, { port })
        yield* Deferred.await(stop)
      }),
    ),
  )

  return Effect.runPromise(Deferred.await(started)).then(({ port }) => ({
    port,
    close: async () => {
      await Effect.runPromise(Deferred.succeed(stop, undefined))
      await Effect.runPromise(Fiber.join(fiber).pipe(Effect.ignore))
    },
  }))
}

export const createFakeHubWaiters = () => {
  const waiters: Array<() => void> = []
  const notify = () => {
    for (const waiter of waiters) {
      waiter()
    }
  }
  const waitFor = (condition: () => boolean): Promise<void> =>
    condition()
      ? Promise.resolve()
      : new Promise<void>(resolve => {
          const check = () => {
            if (condition()) {
              const index = waiters.indexOf(check)
              if (index >= 0) {
                waiters.splice(index, 1)
              }
              resolve()
            }
          }
          waiters.push(check)
          notify()
        })
  const releaseAll = () => {
    for (const waiter of waiters.splice(0)) {
      waiter()
    }
  }
  return { notify, waitFor, releaseAll }
}
