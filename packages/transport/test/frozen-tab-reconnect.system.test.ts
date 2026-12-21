import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { Effect, Exit, Layer, Option, Schedule, Scope, Stream } from 'effect'
import * as Socket from 'effect/socket/Socket'
import { connect } from '../src/client.ts'
import { type Authenticated, layerStaticTokens, serve } from '../src/index.ts'
import { logAppend, makeFixtures } from './fixtures.ts'

/**
 * A hidden browser tab can be frozen while its WebSocket handshake completes on the network thread: the server's Hello
 * deadline runs, the page's `open` event and timers do not. On thaw the page sees `open`, then whatever the server sent
 * meanwhile, then the close. A Hello deadline missed that way says nothing about the token, so the client must dial
 * again instead of ending as if the session were refused.
 */

const alice: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: { project: 'p1' } }

const serveKernel = (options: { readonly kernel: KernelShape; readonly port?: number }) =>
  serve({ expose: ['log.append'], port: options.port, helloTimeout: '100 millis' }).pipe(
    Effect.provideService(Kernel, options.kernel),
    Effect.provide(layerStaticTokens(new Map([['alice-token', alice]]))),
  )

/** A WebSocket whose events are held until the server closes it, then dispatched in arrival order, as a thawed tab sees them. */
class FrozenWebSocket extends globalThis.WebSocket {
  private frozen = true
  private readonly held: Array<() => void> = []
  private readonly wrapped = new Map<unknown, EventListener>()

  override get readyState() {
    return this.frozen ? globalThis.WebSocket.CONNECTING : super.readyState
  }

  override addEventListener(type: string, listener: EventListener, options?: AddEventListenerOptions | boolean) {
    const gated: EventListener = event => {
      if (this.frozen && event.type !== 'close') return void this.held.push(() => listener(event))
      this.frozen = false
      for (const dispatch of this.held.splice(0)) dispatch()
      listener(event)
    }
    this.wrapped.set(listener, gated)
    super.addEventListener(type, gated, options)
  }

  override removeEventListener(type: string, listener: EventListener, options?: EventListenerOptions | boolean) {
    super.removeEventListener(type, this.wrapped.get(listener) ?? listener, options)
  }
}

/** Sockets are live until `freezeNext` is set; the next one dialed is then frozen past the server's Hello deadline. */
const freezer = { freezeNext: false }
const freezingOnce = Layer.succeed(Socket.WebSocketConstructor)(url => {
  if (!freezer.freezeNext) return new globalThis.WebSocket(url)
  freezer.freezeNext = false
  return new FrozenWebSocket(url)
})

describe('a reconnect frozen past the Hello deadline', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('dials again instead of ending the session as refused', () =>
      Effect.gen(function* () {
        const fixtures = yield* makeFixtures
        const kernel = yield* makeKernel([fixtures.plugin])
        const firstScope = yield* Scope.make()
        const first = yield* serveKernel({ kernel }).pipe(Scope.provide(firstScope))
        const port = Number(new URL(first.url).port)
        const client = yield* connect(first.wsUrl, {
          token: 'alice-token',
          openTimeout: '5 seconds',
          reconnect: Schedule.spaced('20 millis'),
        }).pipe(Effect.provide(freezingOnce))
        yield* Scope.close(firstScope, Exit.void)
        yield* client.status.pipe(
          Stream.filter(status => status === 'reconnecting'),
          Stream.runHead,
        )
        yield* serveKernel({ kernel, port })
        freezer.freezeNext = true
        const settled = yield* client.status.pipe(
          Stream.filter(status => status !== 'reconnecting'),
          Stream.runHead,
        )
        assert.strictEqual(Option.getOrUndefined(settled), 'connected')
        assert.strictEqual((yield* client.invoke(logAppend, { text: 'after the thaw' })).cursor, '1')
      }),
    )
  })
})
