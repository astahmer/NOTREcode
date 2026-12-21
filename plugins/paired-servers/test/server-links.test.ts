import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Schedule } from 'effect'
import { Socket } from 'effect/socket'
import { TestClock } from 'effect/testing'
import { WebServerFailure } from '../src/contracts.ts'
import { makeServerLinks } from '../src/server-links.ts'

/**
 * A paired machine that goes silent without closing its socket (a suspended laptop, a Tailscale path that drops packets,
 * a frozen `notre serve`): QA 2026-12-11 blackholed build-box for 31 s and this server's link kept reading `online`, so an
 * open fleet thread kept "Working" with no offline line. The link must notice the silence on its own.
 */

type Listener = (event: Socket.WebSocketEvent) => void

const welcome = JSON.stringify({
  _tag: 'Welcome',
  participant: { id: 'owner', kind: 'human' },
  generation: { id: 1, identity: 'g1', plugins: [], changes: { added: [], removed: [], changed: [] }, diagnostics: [] },
  protocol: 2,
})

/** An in-memory paired server: welcomes each dial and answers pings until it goes silent. */
const silentAfterWelcome = (silent: () => boolean) =>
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
        if (typeof data !== 'string' || silent()) return
        if (data.includes('"Hello"')) emit('message', { data: welcome })
        const ping = /"_tag":"Ping","id":"([^"]+)"/u.exec(data)
        if (ping !== null) emit('message', { data: JSON.stringify({ _tag: 'Pong', id: ping[1] }) })
      },
    }
    return socket
  })

const buildBox = { name: 'build-box', url: 'http://build-box.test:7340', token: 'secret:SERVER_BuildBox' }

describe('server links', () => {
  it.live('a paired server that goes silent without closing its socket stops reading online', () =>
    Effect.gen(function* () {
      let silent = false
      const links = yield* makeServerLinks({
        servers: [buildBox],
        tokenOf: () => Effect.succeed('t'),
        webSocket: silentAfterWelcome(() => silent),
        heartbeat: { interval: '30 millis', timeout: '30 millis' },
      })
      yield* links.client(buildBox)
      assert.strictEqual((yield* links.status(buildBox)).status, 'online')
      silent = true
      const status = yield* links.status(buildBox).pipe(
        Effect.map(link => link.status),
        Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: status => status !== 'online' }),
        Effect.timeoutOption('2 seconds'),
      )
      assert.deepStrictEqual(status._tag === 'Some' ? status.value : 'still online after 2 s', 'connecting')
    }).pipe(Effect.scoped),
  )

  it.live('a token that cannot be read is read once per retry window and keeps its re-pair hint', () =>
    Effect.gen(function* () {
      let reads = 0
      const links = yield* makeServerLinks({
        servers: [buildBox],
        tokenOf: () =>
          Effect.suspend(() => {
            reads += 1
            return Effect.fail(new WebServerFailure({ message: 'the token build-box was paired with cannot be read', hint: 'Pair it again.' }))
          }),
        webSocket: silentAfterWelcome(() => false),
      })
      const failures = yield* Effect.forEach([1, 2, 3], () => Effect.flip(links.client(buildBox)))
      assert.strictEqual(reads, 1)
      assert.deepStrictEqual(
        failures.map(failure => failure.hint),
        ['Pair it again.', 'Pair it again.', 'Pair it again.'],
      )
    }).pipe(Effect.scoped),
  )

  // 2026-12-18: a paired server whose token was gone had the page redial it every 10 s, each read running the keychain and
  // bw CLIs for 1-25 s on a loaded machine.
  it.effect('a token that cannot be read is left alone past the offline window', () =>
    Effect.gen(function* () {
      let reads = 0
      const links = yield* makeServerLinks({
        servers: [buildBox],
        tokenOf: () =>
          Effect.suspend(() => {
            reads += 1
            return Effect.fail(new WebServerFailure({ message: 'the token build-box was paired with cannot be read', hint: 'Pair it again.' }))
          }),
        webSocket: silentAfterWelcome(() => false),
      })
      yield* Effect.flip(links.client(buildBox))
      yield* TestClock.adjust('1 minute')
      yield* Effect.flip(links.client(buildBox))
      assert.strictEqual(reads, 1)
      yield* TestClock.adjust('5 minutes')
      yield* Effect.flip(links.client(buildBox))
      assert.strictEqual(reads, 2)
    }).pipe(Effect.scoped),
  )
})
