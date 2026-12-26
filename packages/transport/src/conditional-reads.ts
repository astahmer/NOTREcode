import { Effect, type Fiber, Layer, Option, Schema } from 'effect'
import { Socket } from 'effect/socket'

export interface StoredAnswer {
  readonly etag: string
  readonly value: Schema.Json
}

/** Where conditional reads keep their answers beyond the page, so a reload or a second tab revalidates instead of reading. */
export interface AnswerStore {
  readonly get: (key: string) => Effect.Effect<StoredAnswer | undefined>
  readonly put: (key: string, answer: StoredAnswer) => Effect.Effect<void>
  readonly clear: Effect.Effect<void>
}

/** The fields a conditional-read client adds to `Hello` and `Invoke`; only the server reads them. */
export const conditionalFields = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ ifNoneMatch: Schema.optional(Schema.String), contractsEtag: Schema.optional(Schema.String) })),
)

/** `frame` (a JSON object's text) with one more field. */
export const withField = (options: { readonly frame: string; readonly name: string; readonly value: Schema.Json }) =>
  `${options.frame.slice(0, options.frame.lastIndexOf('}'))},${JSON.stringify(options.name)}:${JSON.stringify(options.value)}}`

const decodeInvoke = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String, operation: Schema.String, input: Schema.optional(Schema.Json) })),
)
const decodeJoined = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ id: Schema.String, calls: Schema.Array(Schema.Json) })))
const decodeAnswer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String, output: Schema.optional(Schema.Json), etag: Schema.optional(Schema.String) })),
)
const decodeWelcome = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      participant: Schema.Struct({ id: Schema.String }),
      contracts: Schema.optional(Schema.Json),
      contractsEtag: Schema.optional(Schema.String),
    }),
  ),
)

const contractsKey = 'contracts'
/** Answers held in memory for a page's views, never the whole session; a reload reads `store`. */
const heldInMemory = 128

const matches = (operation: string, pattern: string) => (pattern.endsWith('.*') ? operation.startsWith(pattern.slice(0, -1)) : operation === pattern)
const tagged = (frame: string, tag: string) => frame.startsWith(`{"_tag":"${tag}"`)

type Outgoing = string | Uint8Array<ArrayBuffer>

export interface ConditionalReads {
  /** Wraps the `Socket.WebSocketConstructor` it is given; provide it to `connect`. */
  readonly layer: Layer.Layer<Socket.WebSocketConstructor, never, Socket.WebSocketConstructor>
  /** Forgets every answer, in memory and in `store`. */
  readonly clear: Effect.Effect<void>
}

/**
 * Conditional reads below the client, on its socket: an `Invoke` of a read `revalidate` or `inMemory` names (operation ids or
 * `prefix.*`) carries the etag of the answer held for it, and the server answers `NotModified` instead of the same bytes;
 * the client reads the held answer as the `Result` it always did. `Hello` does the same for the contract fingerprints.
 * Naming a read vouches it is one. A server that predates them ignores both fields and answers in full. Its own module,
 * so the client itself (and the SDK) ships none of it.
 */
export const makeConditionalReads = (options: {
  readonly revalidate: ReadonlyArray<string>
  /** Reads named like `revalidate`'s whose answers stay in memory: a thread's content never reaches `store`. */
  readonly inMemory?: ReadonlyArray<string>
  readonly store?: AnswerStore | undefined
}): ConditionalReads => {
  const memory = new Map<string, StoredAnswer>()
  const clear = Effect.suspend(() => {
    memory.clear()
    return options.store?.clear ?? Effect.void
  })

  // The socket's callbacks are where these effects start: the page's WebSocket knows no Effect.
  const wrap = (
    socket: Socket.WebSocketLike,
    run: { readonly promise: <A>(effect: Effect.Effect<A>) => Promise<A>; readonly fork: (effect: Effect.Effect<void>) => Fiber.Fiber<void> },
  ): Socket.WebSocketLike => {
    const held = (key: string, stored: boolean): StoredAnswer | Promise<StoredAnswer | undefined> | undefined => {
      const kept = memory.get(key)
      return kept !== undefined || options.store === undefined || !stored ? kept : run.promise(options.store.get(key))
    }
    const keep = (key: string, answer: StoredAnswer, stored: boolean) => {
      const unchanged = memory.get(key)?.etag === answer.etag
      memory.delete(key)
      memory.set(key, answer)
      const oldest = memory.size > heldInMemory ? memory.keys().next() : undefined
      if (oldest !== undefined && oldest.done !== true) memory.delete(oldest.value)
      if (!unchanged && stored && options.store !== undefined) run.fork(options.store.put(key, answer))
    }
    let participant: string | undefined
    let heldContracts: StoredAnswer | undefined
    const pending = new Map<string, { readonly key: string; readonly stored: boolean; readonly held: StoredAnswer | undefined }>()
    // A lookup in `store` is asynchronous: frames behind it wait, so none overtakes the `Invoke` it would cancel or follow.
    let behind: Promise<void> | undefined
    let waiting = 0
    const sendNow = (frame: Outgoing) => {
      // Closing, or closed while the frame waited: the socket's close event ends the connection. A browser throws for
      // neither, it logs an error.
      if (socket.readyState === 1) socket.send(frame)
    }
    const later = (frame: Outgoing | Promise<Outgoing>) => {
      waiting += 1
      behind = Promise.all([behind, frame]).then(([, ready]) => {
        sendNow(ready)
        waiting -= 1
        if (waiting === 0) behind = undefined
      })
    }
    const withHeld = (key: string, stored: boolean, use: (answer: StoredAnswer | undefined) => string): string | Promise<string> => {
      const answer = held(key, stored)
      return answer instanceof Promise ? answer.then(use) : use(answer)
    }
    const conditional = (frame: string): string | Promise<string> => {
      if (tagged(frame, 'Hello'))
        return withHeld(contractsKey, true, contracts => {
          heldContracts = contracts
          return withField({ frame, name: 'contractsEtag', value: contracts?.etag ?? '' })
        })
      if (participant === undefined) return frame
      if (tagged(frame, 'Joined')) {
        const joined = Option.getOrUndefined(decodeJoined(frame))
        if (joined === undefined) return frame
        const calls = joined.calls.map(call => conditional(JSON.stringify(call)))
        const rejoined = (texts: ReadonlyArray<string>) => `{"_tag":"Joined","id":${JSON.stringify(joined.id)},"calls":[${texts.join(',')}]}`
        const ready = calls.filter(call => typeof call === 'string')
        return ready.length === calls.length ? rejoined(ready) : Promise.all(calls).then(rejoined)
      }
      if (!tagged(frame, 'Invoke')) return frame
      const invoke = Option.getOrUndefined(decodeInvoke(frame))
      if (invoke === undefined) return frame
      const names = (patterns: ReadonlyArray<string> | undefined) => patterns?.some(pattern => matches(invoke.operation, pattern)) === true
      const stored = names(options.revalidate)
      if (!stored && !names(options.inMemory)) return frame
      const key = `${participant}\n${invoke.operation}\n${JSON.stringify(invoke.input ?? null)}`
      return withHeld(key, stored, answer => {
        pending.set(invoke.id, { key, stored, held: answer })
        return withField({ frame, name: 'ifNoneMatch', value: answer?.etag ?? '' })
      })
    }
    const welcomed = (frame: string): string => {
      const welcome = Option.getOrUndefined(decodeWelcome(frame))
      if (welcome === undefined) return frame
      participant = welcome.participant.id
      if (welcome.contractsEtag === undefined) return frame
      if (welcome.contracts !== undefined) {
        keep(contractsKey, { etag: welcome.contractsEtag, value: welcome.contracts }, true)
        return frame
      }
      return heldContracts?.etag === welcome.contractsEtag ? withField({ frame, name: 'contracts', value: heldContracts.value }) : frame
    }
    const answered = (frame: string): string => {
      if (tagged(frame, 'Welcome')) return welcomed(frame)
      if (tagged(frame, 'Rejected')) {
        run.fork(clear)
        return frame
      }
      const notModified = tagged(frame, 'NotModified')
      if (!notModified && !tagged(frame, 'Result') && !tagged(frame, 'Failure')) return frame
      const answer = Option.getOrUndefined(decodeAnswer(frame))
      const request = answer === undefined ? undefined : pending.get(answer.id)
      if (answer === undefined || request === undefined) return frame
      pending.delete(answer.id)
      if (notModified && request.held !== undefined) {
        keep(request.key, request.held, request.stored)
        return JSON.stringify({ _tag: 'Result', id: answer.id, output: request.held.value })
      }
      if (answer.etag !== undefined && answer.output !== undefined) keep(request.key, { etag: answer.etag, value: answer.output }, request.stored)
      return frame
    }
    const listeners = new Map<(event: Socket.WebSocketEvent) => void, (event: Socket.WebSocketEvent) => void>()
    return {
      get readyState() {
        return socket.readyState
      },
      addEventListener: (type, listener, listenerOptions) => {
        if (type !== 'message') return socket.addEventListener(type, listener, listenerOptions)
        const onMessage = (event: Socket.WebSocketEvent) => {
          if (typeof event.data !== 'string') return listener(event)
          const frame = answered(event.data)
          listener(frame === event.data ? event : { type: 'message', data: frame })
        }
        listeners.set(listener, onMessage)
        socket.addEventListener(type, onMessage, listenerOptions)
      },
      removeEventListener: (type, listener) => {
        const onMessage = type === 'message' ? listeners.get(listener) : undefined
        if (onMessage !== undefined) listeners.delete(listener)
        socket.removeEventListener(type, onMessage ?? listener)
      },
      close: (code, reason) => socket.close(code, reason),
      send: data => {
        const frame = typeof data === 'string' ? conditional(data) : data
        if (frame instanceof Promise || behind !== undefined) return later(frame)
        sendNow(frame)
      },
    }
  }

  return {
    layer: Layer.effect(Socket.WebSocketConstructor)(
      Effect.gen(function* () {
        const makeWebSocket = yield* Effect.service(Socket.WebSocketConstructor)
        const context = yield* Effect.context<never>()
        const run = { promise: Effect.runPromiseWith(context), fork: Effect.runForkWith(context) }

        return (url: string, socketOptions?: Socket.WebSocketConstructorOptions) => wrap(makeWebSocket(url, socketOptions), run)
      }),
    ),
    clear,
  }
}
