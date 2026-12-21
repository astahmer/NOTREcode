import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { assert, describe, it } from '@effect/vitest'
import type { ChatConnection, ChatInbound } from '@notrecode/chat-bridge/contracts'
import { Deferred, Effect, Layer, Option, Queue, Redacted, Schedule, Scope, Stream } from 'effect'
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { Socket } from 'effect/socket'
import { discordAdapter } from '../src/adapter.ts'
import { fakeRelay } from './fake-relay.ts'
import { type FakeChannel, fakeChannel, fakeDiscord, testInstance } from './fake-rest.ts'

/**
 * `chat-bridge.transport: relay`: the server reads Discord through the Cloudflare object instead of holding the Gateway.
 * The relay socket is in memory and Discord's REST API is a loopback fixture; the single-listener lock is the same
 * Discord message the Gateway listener uses.
 */
const lease = { ttlMs: 10_000, renewMs: 50 }

const server = (options: {
  readonly channel: FakeChannel
  readonly home: string
  readonly scope: Scope.Scope
  readonly routed?: { readonly id: string; readonly priority: number }
  /** The bridge's places; defaults to one mirror. */
  readonly places?: ReadonlyArray<{ readonly place: string; readonly guild: string; readonly after?: string; readonly kind?: 'mirror' | 'channel' }>
}) =>
  Effect.gen(function* () {
    const relay = yield* fakeRelay
    const discord = yield* fakeDiscord([], options.channel)
    const adapter = yield* discordAdapter({
      token: Redacted.make('test-bot-token'),
      guildId: 'guild-1',
      channelId: 'channel-1',
      baseUrl: discord.baseUrl,
      instance: testInstance(options.home),
      lease,
      relay: { url: 'https://relay.invalid', token: Redacted.make('relay-secret'), socket: relay.socket, routed: options.routed },
    }).pipe(Effect.provide(FetchHttpClient.layer))
    const inbound = yield* Queue.unbounded<ChatInbound>()
    /** The connection handlers in the order the listener called them. */
    const calls: Array<string> = []
    const release = yield* Deferred.make<void>()
    yield* adapter
      .listen({
        guilds: [],
        places: Effect.succeed(options.places ?? [{ place: 'thread-1', guild: 'guild-1', after: '500' }]),
        ready: () => Effect.sync(() => calls.push('ready')),
        movedAway: places => Effect.sync(() => calls.push(`movedAway:${places.join(',')}`)),
        message: message => Queue.offer(inbound, message).pipe(Effect.andThen(Deferred.await(release))),
        command: command =>
          Effect.succeed(
            command.kind === 'suggest'
              ? { _tag: 'Choices', choices: [`${command.name}-a`, `${command.name}-b`] }
              : { _tag: 'Reply', text: `set ${command.value}` },
          ),
        press: press =>
          Effect.succeed(
            press.moved === true
              ? { _tag: 'Reply', text: 'moved here' }
              : press.button.endsWith(':approve')
                ? { _tag: 'Update', text: `approved by ${press.authorId}` }
                : { _tag: 'Reply', text: 'not yours' },
          ),
      })
      .pipe(Scope.provide(options.scope))

    const reaches = (matches: (connection: ChatConnection) => boolean) =>
      adapter.connectionChanges.pipe(Stream.filter(matches), Stream.runHead, Effect.timeout('4 seconds'), Effect.map(Option.getOrThrow))
    return { adapter, relay, discord, reaches, release, calls, nextInbound: Queue.take(inbound).pipe(Effect.timeout('4 seconds')) }
  }).pipe(Effect.provideService(Scope.Scope, options.scope))

/** Waits for the listener to call `ready`: the connection reads ready a moment before the handler runs. */
const readyCalled = (calls: ReadonlyArray<string>) =>
  Effect.suspend(() => (calls.includes('ready') ? Effect.void : Effect.fail('not yet'))).pipe(
    Effect.retry(Schedule.spaced('10 millis')),
    Effect.timeout('4 seconds'),
  )

describe('discord adapter over the Cloudflare relay', () => {
  it.live('holds the lock, watches the bridge places, acks each event only after its handler, answers commands and touches after a post', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { adapter, relay, reaches, release, nextInbound } = yield* server({ channel: fakeChannel(), home: '/scratch/a', scope: yield* Effect.scope })
        assert.deepStrictEqual(yield* relay.next, { _tag: 'Hello', token: 'relay-secret' })
        yield* relay.welcome
        assert.deepStrictEqual(yield* relay.next, {
          _tag: 'Watch',
          bot: 'bot-1',
          places: [
            { place: 'channel-1', guild: 'guild-1' },
            { place: 'thread-1', guild: 'guild-1', after: '500' },
          ],
        })
        assert.deepStrictEqual(
          [yield* relay.next, yield* relay.next, yield* relay.next],
          [
            { _tag: 'Choices', name: 'model', choices: ['model-a', 'model-b'] },
            { _tag: 'Choices', name: 'effort', choices: ['effort-a', 'effort-b'] },
            { _tag: 'Choices', name: 'profile', choices: ['profile-a', 'profile-b'] },
          ],
        )
        yield* reaches(connection => connection.state === 'ready')

        const message = { id: '501', place: 'thread-1', guild: 'guild-1', authorId: 'person-1', authorName: 'ada', text: 'hello' }
        yield* relay.event({ _tag: 'Message', seq: 1, message })
        assert.deepStrictEqual(yield* nextInbound, message)
        assert.strictEqual(yield* relay.unread, 0, 'no ack while the handler still runs')
        yield* Deferred.succeed(release, undefined)
        assert.deepStrictEqual(yield* relay.next, { _tag: 'Ack', seq: 1 })

        yield* relay.event({
          _tag: 'Command',
          seq: 2,
          command: { id: 'i-1', kind: 'run', name: 'model', value: 'opus', place: 'thread-1', authorId: 'person-1' },
        })
        assert.deepStrictEqual(yield* relay.next, { _tag: 'Answer', id: 'i-1', text: 'set opus' })
        assert.deepStrictEqual(yield* relay.next, { _tag: 'Ack', seq: 2 })

        // A button press goes to the bridge; a settled one rewrites its message, a refused one answers privately.
        yield* relay.event({ _tag: 'Component', seq: 3, component: { id: 'i-2', customId: 'notre:run:r-1:approve', place: 'thread-1', authorId: 'person-1' } })
        assert.deepStrictEqual(yield* relay.next, { _tag: 'Update', id: 'i-2', text: 'approved by person-1' })
        assert.deepStrictEqual(yield* relay.next, { _tag: 'Ack', seq: 3 })
        yield* relay.event({ _tag: 'Component', seq: 4, component: { id: 'i-3', customId: 'notre:run:r-1:deny', place: 'thread-1', authorId: 'person-2' } })
        assert.deepStrictEqual(yield* relay.next, { _tag: 'Answer', id: 'i-3', text: 'not yours' })
        assert.deepStrictEqual(yield* relay.next, { _tag: 'Ack', seq: 4 })

        yield* adapter.post({ place: 'thread-1', text: 'the agent answered' })
        assert.deepStrictEqual(yield* relay.next, { _tag: 'Touch', place: 'thread-1' })

        const opened = yield* adapter.openThread({ name: 'a new mirror' })
        const rewatched = yield* relay.next
        assert.strictEqual(rewatched._tag, 'Watch')
        if (rewatched._tag !== 'Watch') return
        assert.deepInclude(rewatched.places, { place: opened.place, guild: 'guild-1' })
        assert.strictEqual(relay.dials.count, 1)
      }),
    ),
  )

  it.live('a second server on the same bot waits in standby and never dials the relay', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const channel = fakeChannel()
        const first = yield* server({ channel, home: '/scratch/a', scope: yield* Effect.scope })
        yield* first.relay.next
        const second = yield* server({ channel, home: '/scratch/b', scope: yield* Effect.scope })
        const waiting = yield* second.reaches(connection => connection.state === 'standby')
        assert.include(waiting.problem ?? '', 'test-host (/scratch/a)')
        assert.strictEqual(second.relay.dials.count, 0)
        yield* second.adapter.takeover
        assert.deepStrictEqual(yield* second.relay.next, { _tag: 'Hello', token: 'relay-secret' })
        yield* first.reaches(connection => connection.state === 'standby')
      }),
    ),
  )

  it.live('a relay token the object refuses stops the listener with the repair', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { relay, reaches } = yield* server({ channel: fakeChannel(), home: '/scratch/a', scope: yield* Effect.scope })
        yield* relay.next
        yield* relay.close(4401)
        const refused = yield* reaches(connection => connection.state === 'refused')
        assert.include(refused.hint ?? '', 'notre secrets set CHAT_BRIDGE_RELAY_TOKEN')
        assert.strictEqual(relay.dials.count, 1)
      }),
    ),
  )

  it.live('routed: a server back after failover moved its conversations is told which, before it recovers anything (M50, D127)', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { relay, calls } = yield* server({
          channel: fakeChannel(),
          home: '/scratch/a',
          scope: yield* Effect.scope,
          routed: { id: 'host:/scratch/a', priority: 0 },
        })
        yield* relay.next
        yield* relay.welcomeMoved(['thread-1'])
        yield* readyCalled(calls)
        assert.deepStrictEqual(calls, ['movedAway:thread-1', 'ready'], 'it lets go of the moved thread before reading Discord history')
        // On the server a conversation moved to, a button press there says so, so the bridge can answer why.
        for (let request = yield* relay.next; request._tag !== 'Choices' || request.name !== 'profile'; request = yield* relay.next);
        yield* relay.event({
          _tag: 'Component',
          seq: 1,
          component: { id: 'i-9', customId: 'notre:run:r-1:approve', place: 'thread-9', authorId: 'person-1', moved: true },
        })
        assert.deepStrictEqual(yield* relay.next, { _tag: 'Answer', id: 'i-9', text: 'moved here' })
      }),
    ),
  )

  it.live('a welcome without moved conversations, as an older relay sends it, calls only ready', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { relay, calls } = yield* server({ channel: fakeChannel(), home: '/scratch/a', scope: yield* Effect.scope, routed: { id: 'a', priority: 0 } })
        yield* relay.next
        yield* relay.welcome
        yield* readyCalled(calls)
        assert.deepStrictEqual(calls, ['ready'])
      }),
    ),
  )

  it.live('routed (D117): two servers on one bot both dial the relay without the lock, each naming itself and which place is its own', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const channel = fakeChannel()
        // A second channel the bridge lists (`chatBridge.channels.set`) takes new posts for anyone, like the configured one.
        const places = [
          { place: 'thread-1', guild: 'guild-1', after: '500', kind: 'mirror' as const },
          { place: 'channel-2', guild: 'guild-1', kind: 'channel' as const },
        ]
        const first = yield* server({ channel, home: '/scratch/a', scope: yield* Effect.scope, routed: { id: 'host:/scratch/a', priority: 2 }, places })
        const second = yield* server({ channel, home: '/scratch/b', scope: yield* Effect.scope, routed: { id: 'host:/scratch/b', priority: 0 } })
        assert.deepStrictEqual(yield* first.relay.next, { _tag: 'Hello', token: 'relay-secret', server: 'host:/scratch/a', priority: 2 })
        assert.deepStrictEqual(yield* second.relay.next, { _tag: 'Hello', token: 'relay-secret', server: 'host:/scratch/b', priority: 0 })
        yield* first.relay.welcome
        assert.deepStrictEqual(yield* first.relay.next, {
          _tag: 'Watch',
          bot: 'bot-1',
          places: [
            { place: 'channel-1', guild: 'guild-1', kind: 'channel' },
            { place: 'thread-1', guild: 'guild-1', after: '500', kind: 'mirror' },
            { place: 'channel-2', guild: 'guild-1', kind: 'channel' },
          ],
          server: 'host:/scratch/a',
          priority: 2,
        })
        yield* first.reaches(connection => connection.state === 'ready')
        yield* second.relay.welcome
        yield* second.reaches(connection => connection.state === 'ready')
        assert.isEmpty(channel.messages, 'no lock message was written: nobody waits in standby')
      }),
    ),
  )

  it.live('a session that got through starts the reconnect backoff over, so a long-running pull never waits a minute between sessions (M60)', () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The hub answers the relay socket 426, so a peer of a routed Gateway pulls over HTTP for good: each pull session
        // ends after `socketRetryMs` to try the socket again. Every session here gets through; with the backoff kept
        // from the first drop the waits grow 1 s, 2 s, 4 s and so on (a minute after half an hour at the real 5 min),
        // while a fresh backoff waits about a second each time.
        const pulls = { count: 0 }
        const context = yield* Layer.build(NodeHttpServer.layerTest)
        const relayUrl = yield* Effect.gen(function* () {
          yield* HttpServer.serveEffect(
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest

              const path = new URL(request.url, 'http://fixture').pathname
              if (path === '/relay/events') pulls.count += 1
              return HttpServerResponse.jsonUnsafe(path === '/relay/events' ? { events: [] } : { ok: true })
            }),
          )
          return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
        }).pipe(Effect.provideContext(context))
        const refused = Socket.make({
          reader: Effect.fail(new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1006 }) })),
          writer: Effect.succeed({ write: () => Effect.void, writeAll: () => Effect.void }),
        })
        const discord = yield* fakeDiscord([], fakeChannel())
        const adapter = yield* discordAdapter({
          token: Redacted.make('test-bot-token'),
          guildId: 'guild-1',
          channelId: 'channel-1',
          baseUrl: discord.baseUrl,
          instance: testInstance('/scratch/a'),
          lease,
          relay: {
            url: relayUrl,
            token: Redacted.make('relay-secret'),
            socket: refused,
            routed: { id: 'a', priority: 0 },
            pullIntervalMs: 10,
            socketRetryMs: 30,
          },
        }).pipe(Effect.provide(FetchHttpClient.layer))
        const sessions = { count: 0 }
        yield* adapter
          .listen({
            guilds: [],
            places: Effect.succeed([]),
            ready: () => Effect.sync(() => (sessions.count += 1)),
            message: () => Effect.void,
            command: () => Effect.succeed({ _tag: 'Reply', text: '' }),
            press: () => Effect.succeed({ _tag: 'Reply', text: '' }),
          })
          .pipe(Scope.provide(yield* Effect.scope))
        // Four sessions inside 4.5 s: a backoff kept from the first drop would still be waiting for its third.
        yield* Effect.suspend(() => (pulls.count >= 4 && sessions.count >= 4 ? Effect.void : Effect.fail('not yet'))).pipe(
          Effect.retry(Schedule.spaced('50 millis')),
          Effect.timeoutOption('4500 millis'),
        )
        assert.isAtLeast(pulls.count, 4, 'the relay was pulled in every session')
        assert.isAtLeast(sessions.count, 4, 'about one session a second: each reconnect waited a second, not 1, 2, 4 s')
      }),
    ),
  )
})
