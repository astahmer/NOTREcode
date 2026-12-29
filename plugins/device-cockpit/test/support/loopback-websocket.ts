import { Effect, Queue, Stream } from 'effect'
import type { Cause, Scope } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { Socket } from 'effect/socket'
import { DeviceOperationFailed } from '../../src/domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../../src/domain/device-errors.ts'
import type { HubSocket } from '../../src/server/device-hub.ts'

export interface LoopbackServerSocket {
  readonly send: (message: Uint8Array | string) => void
  readonly close: (code?: number) => void
  readonly onMessage: (handler: (message: Uint8Array | string) => void) => void
  readonly onClose: (handler: () => void) => void
  readonly isOpen: () => boolean
}

const writeSync = (effect: Effect.Effect<void, Socket.SocketError>) => {
  Effect.runSync(Effect.exit(effect))
}

/**
 * Accepts a WebSocket upgrade on the Effect HTTP server and exposes the connection to the fake hub's synchronous
 * message API. Reading keeps the request alive until the client closes; writing is queued straight to the socket.
 */
export const serveEffectWebSocket = (
  request: HttpServerRequest.HttpServerRequest,
  onConnection: (connection: LoopbackServerSocket) => void,
): Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, Scope.Scope> =>
  Effect.gen(function* () {
    const socket = yield* request.upgrade
    const reader = yield* socket.reader
    const writer = yield* socket.writer
    let open = true
    const messageHandlers = new Set<(message: Uint8Array | string) => void>()
    const closeHandlers = new Set<() => void>()

    const notifyClose = () => {
      if (!open) {
        return
      }
      open = false
      for (const handler of closeHandlers) {
        handler()
      }
      closeHandlers.clear()
      messageHandlers.clear()
    }

    const connection: LoopbackServerSocket = {
      send: message => {
        if (!open) {
          return
        }
        writeSync(writer.write(message))
      },
      close: (code = 1000) => {
        if (!open) {
          return
        }
        writeSync(writer.write(new Socket.CloseEvent(code, '')))
        notifyClose()
      },
      onMessage: handler => {
        if (!open) {
          return
        }
        messageHandlers.add(handler)
      },
      onClose: handler => {
        if (!open) {
          handler()
          return
        }
        closeHandlers.add(handler)
      },
      isOpen: () => open,
    }

    onConnection(connection)
    yield* Effect.gen(function* () {
      for (;;) {
        const frames = yield* reader.pull
        for (const frame of frames) {
          for (const handler of messageHandlers) {
            handler(frame)
          }
        }
      }
    }).pipe(
      Effect.catchTag('SocketError', () => Effect.void),
      Effect.ensuring(Effect.sync(notifyClose)),
    )

    return HttpServerResponse.empty()
  })

interface QueueHandlers<A> {
  readonly onMessage: (message: A) => void
  readonly onClose: () => void
}

const queueHandlers = <A, E>(queue: Queue.Queue<A, E | Cause.Done>): QueueHandlers<A> => ({
  onMessage: message => {
    Queue.offerUnsafe(queue, message)
  },
  onClose: () => {
    Queue.endUnsafe(queue)
  },
})

export const connectWebSocket = (
  requestPath: string,
  baseUrl: string,
  _headers: Readonly<Record<string, string>> = {},
): Effect.Effect<HubSocket, DeviceCockpitOperationError> =>
  Effect.callback<HubSocket, DeviceCockpitOperationError>(resume => {
    const target = new URL(requestPath, baseUrl)
    target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(target.toString())
    ws.binaryType = 'arraybuffer'
    let settled = false
    let open = false
    let closed = false
    const pendingMessages: Array<Uint8Array | string> = []
    const messageHandlers = new Set<(message: Uint8Array | string) => void>()
    const closeHandlers = new Set<() => void>()

    const notifyClose = () => {
      if (closed) {
        return
      }
      closed = true
      open = false
      for (const handler of closeHandlers) {
        handler()
      }
      closeHandlers.clear()
      messageHandlers.clear()
    }

    const deliver = (message: Uint8Array | string) => {
      if (messageHandlers.size === 0) {
        pendingMessages.push(message)
        return
      }
      for (const handler of messageHandlers) {
        handler(message)
      }
    }

    ws.addEventListener('message', event => {
      const data: unknown = event.data
      if (typeof data === 'string') {
        deliver(data)
      } else if (data instanceof ArrayBuffer) {
        deliver(new Uint8Array(data))
      } else if (ArrayBuffer.isView(data)) {
        deliver(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
        data.arrayBuffer().then(
          buffer => deliver(new Uint8Array(buffer)),
          () => undefined,
        )
      }
    })
    ws.addEventListener('error', () => {
      if (!settled) {
        settled = true
        resume(Effect.fail(new DeviceOperationFailed({ message: 'WebSocket connection failed.' })))
      }
    })
    ws.addEventListener('close', event => {
      if (!settled) {
        settled = true
        resume(Effect.fail(new DeviceOperationFailed({ message: `WebSocket connection failed (${event.code}).` })))
        return
      }
      notifyClose()
    })
    ws.addEventListener('open', () => {
      if (settled) {
        return
      }
      settled = true
      open = true
      const socketObject: HubSocket = {
        send: message =>
          Effect.gen(function* () {
            if (!open || ws.readyState !== 1) {
              return yield* Effect.fail(new DeviceOperationFailed({ message: 'The WebSocket is closed.' }))
            }
            try {
              ws.send(typeof message === 'string' ? message : new Uint8Array(message))
            } catch (error) {
              return yield* Effect.fail(new DeviceOperationFailed({ message: `WebSocket send failed: ${String(error)}` }))
            }
          }),
        messages: Stream.callback<Uint8Array | string, DeviceCockpitOperationError>(queue =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const { onMessage, onClose } = queueHandlers(queue)
              messageHandlers.add(onMessage)
              closeHandlers.add(onClose)
              for (const pending of pendingMessages.splice(0)) {
                onMessage(pending)
              }
              if (!open) {
                Queue.endUnsafe(queue)
              }
              return { onMessage, onClose }
            }),
            handlers =>
              Effect.sync(() => {
                messageHandlers.delete(handlers.onMessage)
                closeHandlers.delete(handlers.onClose)
              }),
          ).pipe(Effect.asVoid),
        ),
        close: Effect.sync(() => {
          if (closed) {
            return
          }
          try {
            ws.close(1000)
          } catch {
            void 0
          }
          notifyClose()
        }),
      }
      resume(Effect.succeed(socketObject))
    })

    return Effect.sync(() => {
      if (!settled) {
        try {
          ws.close()
        } catch {
          void 0
        }
      } else if (!closed) {
        try {
          ws.close()
        } catch {
          void 0
        }
        notifyClose()
      }
    })
  })
