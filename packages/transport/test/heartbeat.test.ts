import { assert, describe, it } from '@effect/vitest'
import { Clock, Deferred, Duration, Effect, Layer, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { connect } from '../src/client.ts'

/**
 * A frozen server keeps its socket open and answers nothing (dogfood 2026-12-04 #11: SIGSTOP for 30 s left the page's
 * dot green). With `heartbeat`, the client pings a quiet connection and drops it once nothing arrives, so its status
 * reads `reconnecting`; a server that answers its pings keeps the connection.
 */

type Listener = (event: Socket.WebSocketEvent) => void

const welcome = JSON.stringify({
  _tag: 'Welcome',
  participant: { id: 'alice', kind: 'human' },
  generation: { id: 1, identity: 'g1', plugins: [], changes: { added: [], removed: [], changed: [] }, diagnostics: [] },
  protocol: 2,
})

/** An in-memory server: welcomes each dial, answers `Ping` while it is not frozen (or hands each pong to `holdPong`), and counts the pongs it sent. */
const fakeServer = (options: {
  readonly frozen: () => boolean
  readonly ponged: () => void
  readonly dialed?: () => void
  readonly holdPong?: (answer: () => void) => void
}) =>
  Layer.succeed(Socket.WebSocketConstructor)(() => {
    const listeners = new Map<string, Set<Listener>>()
    const emit = (type: string, event: Socket.WebSocketEvent) => queueMicrotask(() => listeners.get(type)?.forEach(listener => listener(event)))
    const socket: Socket.WebSocketLike & { readyState: number } = {
      readyState: 1,
      addEventListener: (type, listener) => void listeners.set(type, new Set([...(listeners.get(type) ?? []), listener])),
      removeEventListener: (type, listener) => void listeners.get(type)?.delete(listener),
      close: () => {
        socket.readyState = 3
        emit('close', { code: 1000 })
      },
      send: data => {
        if (typeof data !== 'string' || options.frozen()) return
        if (data.includes('"Hello"')) {
          options.dialed?.()
          emit('message', { data: welcome })
        }
        const ping = /"_tag":"Ping","id":"([^"]+)"/u.exec(data)
        if (ping === null) return
        const answer = () => {
          emit('message', { data: JSON.stringify({ _tag: 'Pong', id: ping[1] }) })
          options.ponged()
        }
        if (options.holdPong === undefined) return answer()
        options.holdPong(answer)
      },
    }
    return socket
  })

const heartbeat = { interval: '30 millis', timeout: '30 millis' } as const

describe('heartbeat', () => {
  it.live('a server that answers its pings keeps the connection', () =>
    Effect.gen(function* () {
      const answered = yield* Deferred.make<void>()
      let pongs = 0
      const server = fakeServer({ frozen: () => false, ponged: () => (++pongs === 3 ? Deferred.doneUnsafe(answered, Effect.void) : undefined) })
      const client = yield* connect('ws://fake', { token: 't', heartbeat }).pipe(Effect.provide(server))
      yield* Deferred.await(answered)
      const now = yield* client.status.pipe(Stream.runHead)
      assert.strictEqual(now._tag === 'Some' ? now.value : 'none', 'connected', 'three pings answered, still connected')
    }).pipe(Effect.scoped),
  )

  it.live('a pong that lands later than the timer drifts keeps the connection', () => {
    // Live 2026-12-20: Ping at 61.364 s, Pong at 61.366 s, redial at 81.379 s on a 10 s + 10 s heartbeat. Here each wake
    // comes `drift` late and each pong lands `latency` after its ping, once the watchdog went back to sleep: the
    // browser's timings scaled to the 30 ms beat.
    const drift = 6
    const latency = 10
    let now = 0
    let heldPong: (() => void) | undefined
    const nanos = () => BigInt(now) * 1_000_000n
    const clock: Clock.Clock = {
      currentTimeMillisUnsafe: () => now,
      currentTimeMillis: Effect.sync(() => now),
      currentTimeNanosUnsafe: nanos,
      currentTimeNanos: Effect.sync(nanos),
      monotonicTimeNanosUnsafe: nanos,
      monotonicTimeNanos: Effect.sync(nanos),
      sleep: duration =>
        Effect.callback<void>(resume => {
          const wake = now + Duration.toMillis(duration) + drift
          if (heldPong !== undefined) {
            now += latency
            heldPong()
            heldPong = undefined
          }
          const tick = setImmediate(() => {
            now = Math.max(now, wake)
            resume(Effect.void)
          })
          return Effect.sync(() => clearImmediate(tick))
        }),
    }
    return Effect.gen(function* () {
      const answered = yield* Deferred.make<void>()
      let pongs = 0
      let dials = 0
      const server = fakeServer({
        frozen: () => false,
        ponged: () => (++pongs === 6 ? Deferred.doneUnsafe(answered, Effect.void) : undefined),
        dialed: () => void ++dials,
        holdPong: answer => void (heldPong = answer),
      })
      yield* connect('ws://fake', { token: 't', heartbeat }).pipe(Effect.provide(server))
      yield* Deferred.await(answered)
      assert.strictEqual(dials, 1, 'six pings answered on the first connection')
    }).pipe(Effect.provideService(Clock.Clock, clock), Effect.scoped)
  })

  it.live('a server that stops answering is dropped, so the status reads reconnecting', () =>
    Effect.gen(function* () {
      let frozen = false
      const client = yield* connect('ws://fake', { token: 't', heartbeat }).pipe(Effect.provide(fakeServer({ frozen: () => frozen, ponged: () => undefined })))
      frozen = true
      yield* client.status.pipe(
        Stream.filter(status => status === 'reconnecting'),
        Stream.take(1),
        Stream.runDrain,
      )
    }).pipe(Effect.scoped),
  )
})
