import { assert, describe, it } from '@effect/vitest'
import type { ChatHubRequest, ChatInbound } from '@notrecode/chat-bridge/contracts'
import { openSyncSqlite } from '@notrecode/storage/sync-sqlite'
import { Effect, Option, Queue, Redacted, Schedule, Schema, Scope } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { discordAdapter } from '../src/adapter.ts'
import type { RelayRequest } from '@notrecode/chat-relay/relay-wire'
import { fakeGateway, messageCreate } from './fake-gateway.ts'
import { type Call, fakeChannel, fakeDiscord, testInstance } from './fake-rest.ts'

/**
 * Multiplayer M60 (D146 PROPOSED, VISION §6 item 34): several NOTREcode servers on one bot over the Discord Gateway. One
 * server holds the bot's single Gateway connection (still under the single-listener lock, so a bot never has two) and
 * routes each event the way the Cloudflare Worker does: a thread's messages to the server that owns its conversation, a
 * new channel post to one available server, an offline server's events held until it pulls again. The other servers
 * pull over HTTP from it with the relay protocol they already speak, so they need no change and take no lock.
 *
 * The Gateway is in memory, Discord's REST API a loopback fixture, the router's SQLite in memory; the peer is played by
 * calling the hub's HTTP handler directly, as the server's `/chat-bridge/relay` route does.
 */

/** One event a peer pulls, as much of it as these tests read. */
const HeldEvent = Schema.Struct({ _tag: Schema.String, seq: Schema.Number, message: Schema.optionalKey(Schema.Struct({ text: Schema.String })) })
type HeldEvent = typeof HeldEvent.Type

/** A peer's pull: its held events, and the conversations that left it. */
const decodePulled = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ events: Schema.Array(HeldEvent), moved: Schema.optionalKey(Schema.Array(Schema.String)) })),
)

/** The hub's status page, as much of it as these tests read. */
const decodeStatus = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ servers: Schema.Number, pending: Schema.Number })))

/** The text of a message the bot posted to the fake Discord, or nothing when the call carried none. */
const decodeContent = Schema.decodeUnknownOption(Schema.Struct({ content: Schema.String }))
const contentOf = (call: Call): string => Option.match(decodeContent(call.body), { onNone: () => '', onSome: body => body.content })

const relayToken = 'relay-secret'
const bearer = `Bearer ${relayToken}`

const hubServer = (options: { readonly scope: Scope.Scope; readonly failoverMs?: number; readonly presenceMs?: number }) =>
  Effect.gen(function* () {
    const gateway = yield* fakeGateway
    const channel = fakeChannel()
    const discord = yield* fakeDiscord([], channel)
    const adapter = yield* discordAdapter({
      token: Redacted.make('test-bot-token'),
      guildId: 'guild-1',
      channelId: 'channel-1',
      instance: testInstance('/scratch/hub'),
      socket: gateway.socket,
      baseUrl: discord.baseUrl,
      lease: { ttlMs: 10_000, renewMs: 50 },
      hub: {
        sql: yield* openSyncSqlite(':memory:'),
        server: { id: 'hub', priority: 0 },
        token: Redacted.make(relayToken),
        failoverMs: options.failoverMs ?? 0,
        presenceMs: options.presenceMs ?? 60_000,
        tickMs: 50,
      },
    }).pipe(Effect.provide(FetchHttpClient.layer))
    const inbound = yield* Queue.unbounded<ChatInbound>()
    yield* adapter
      .listen({
        guilds: [],
        places: Effect.succeed([{ place: 'thread-hub', guild: 'guild-1' }]),
        ready: () => Effect.void,
        message: message => Queue.offer(inbound, message),
        command: command =>
          Effect.succeed(command.kind === 'suggest' ? { _tag: 'Choices', choices: ['model-a'] } : { _tag: 'Reply', text: `hub set ${command.value}` }),
        press: () => Effect.succeed({ _tag: 'Reply', text: 'hub pressed' }),
      })
      .pipe(Scope.provide(options.scope))
    yield* gateway.hello(60_000)
    yield* gateway.next
    yield* gateway.dispatch({ t: 'READY', s: 1, d: { user: { id: 'bot-1', username: 'notrebot' }, application: { id: 'app-1' } } })
    const hub = adapter.hub
    if (hub === undefined) return yield* Effect.die('the adapter serves no hub')

    const call = (request: Omit<ChatHubRequest, 'authorization'> & { readonly authorization?: string }) => hub({ authorization: bearer, ...request })
    const post = (body: RelayRequest) => call({ method: 'POST', path: '/relay', query: {}, body: JSON.stringify(body) })
    const pull = (server: string) =>
      call({ method: 'GET', path: '/relay/events', query: { after: '0', server }, body: '' }).pipe(Effect.flatMap(answer => decodePulled(answer.body)))
    const status = call({ method: 'GET', path: '/relay/status', query: {}, body: '' }).pipe(Effect.flatMap(answer => decodeStatus(answer.body)))
    /** Pulls until the server's held events satisfy `done`: the hub routes a Gateway frame a moment after it arrives. */
    const pullUntil = (server: string, done: (events: ReadonlyArray<HeldEvent>) => boolean) =>
      pull(server).pipe(
        Effect.map(pulled => pulled.events),
        Effect.flatMap(events => (done(events) ? Effect.succeed(events) : Effect.fail('not yet'))),
        Effect.retry(Schedule.spaced('20 millis')),
        Effect.timeout('4 seconds'),
      )
    return {
      adapter,
      gateway,
      discord,
      channel,
      call,
      post,
      pull,
      status,
      pullUntil,
      nextInbound: Queue.take(inbound).pipe(Effect.timeout('4 seconds')),
      noInbound: Queue.poll(inbound),
    }
  }).pipe(Effect.provideService(Scope.Scope, options.scope))

/** The fake's recorded calls whose path starts with `prefix`, waited for until at least one is there. */
const callTo = (calls: ReadonlyArray<Call>, matches: (call: Call) => boolean) =>
  Effect.suspend(() => Option.match(Option.fromUndefinedOr(calls.find(matches)), { onNone: () => Effect.fail('not yet'), onSome: Effect.succeed })).pipe(
    Effect.retry(Schedule.spaced('20 millis')),
    Effect.timeout('4 seconds'),
  )

const peerWatch = (server: string, priority: number, places: ReadonlyArray<{ readonly place: string; readonly kind: 'mirror' | 'channel' }>): RelayRequest => ({
  _tag: 'Watch',
  bot: 'bot-1',
  server,
  priority,
  places: places.map(each => ({ place: each.place, guild: 'guild-1', kind: each.kind })),
})

describe('the Gateway holder routes for several servers on one bot', () => {
  it.live('a thread reaches its own server, a new post the available one first by priority, and nothing reaches two', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hub = yield* hubServer({ scope: yield* Effect.scope })
        const watched = yield* hub.post(
          peerWatch('peer-b', 5, [
            { place: 'thread-b', kind: 'mirror' },
            { place: 'channel-1', kind: 'channel' },
          ]),
        )
        assert.strictEqual(watched.status, 200)

        // The hub's own thread: handled here, never queued for the peer.
        yield* hub.gateway.dispatch({ t: 'MESSAGE_CREATE', s: 2, d: messageCreate({ id: '601', channel: 'thread-hub', content: 'for the hub' }) })
        assert.strictEqual((yield* hub.nextInbound).text, 'for the hub')

        // The peer's thread: held for it, not handed to the hub's bridge.
        yield* hub.gateway.dispatch({ t: 'MESSAGE_CREATE', s: 3, d: messageCreate({ id: '602', channel: 'thread-b', content: 'for b' }) })
        const held = yield* hub.pullUntil('peer-b', events => events.length === 1)
        assert.deepInclude(held[0], { _tag: 'Message' })
        assert.strictEqual(held[0]?.message?.text, 'for b')

        // A new post in the shared channel: the peer is first by priority.
        yield* hub.gateway.dispatch({ t: 'MESSAGE_CREATE', s: 4, d: messageCreate({ id: '603', channel: 'channel-1', content: 'a new question' }) })
        const both = yield* hub.pullUntil('peer-b', events => events.length === 2)
        assert.strictEqual(both[1]?.message?.text, 'a new question')
        assert.isTrue(Option.isNone(yield* hub.noInbound), 'the hub handled neither of the peer’s events')

        // Acked events are gone, as on the Worker.
        const lastSeq = both[1]?.seq
        assert.isDefined(lastSeq)
        yield* hub.post({ _tag: 'Ack', seq: lastSeq ?? 0, server: 'peer-b' })
        assert.deepStrictEqual((yield* hub.pull('peer-b')).events, [])

        const status = yield* hub.call({ method: 'GET', path: '/relay/status', query: {}, body: '' })
        assert.strictEqual(status.status, 200)
        assert.deepInclude(yield* decodeStatus(status.body), { pending: 0 })
      }),
    ),
  )

  it.live('refuses a request without the relay token and a peer that does not name itself', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hub = yield* hubServer({ scope: yield* Effect.scope })
        const refused = yield* hub.call({ method: 'GET', path: '/relay/events', query: { server: 'peer-b' }, body: '', authorization: 'Bearer wrong' })
        assert.strictEqual(refused.status, 401)
        const unnamed = yield* hub.post({ _tag: 'Watch', bot: 'bot-1', places: [] })
        assert.strictEqual(unnamed.status, 400)
        const socket = yield* hub.call({ method: 'GET', path: '/relay/socket', query: {}, body: '' })
        assert.strictEqual(socket.status, 426, 'a peer falls back to HTTP pulls')
      }),
    ),
  )

  it.live('an offline peer’s thread gets one waiting line, keeps its messages, and moves to the hub after the failover window', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hub = yield* hubServer({ scope: yield* Effect.scope, presenceMs: 100, failoverMs: 300 })
        yield* hub.post(
          peerWatch('peer-b', 0, [
            { place: 'thread-b', kind: 'mirror' },
            { place: 'channel-1', kind: 'channel' },
          ]),
        )
        // The peer stops pulling: past the presence window the hub counts it offline.
        yield* hub.status.pipe(
          Effect.flatMap(status => (status.servers === 0 ? Effect.void : Effect.fail('not yet'))),
          Effect.retry(Schedule.spaced('20 millis')),
          Effect.timeout('4 seconds'),
        )
        yield* hub.gateway.dispatch({ t: 'MESSAGE_CREATE', s: 2, d: messageCreate({ id: '701', channel: 'thread-b', content: 'anyone there?' }) })
        const waiting = yield* callTo(hub.discord.calls, call => call.method === 'POST' && call.path === '/channels/thread-b/messages')
        assert.match(contentOf(waiting), /waiting here/u)

        // Past the failover window the hub, listening in the same Discord server, adopts the conversation.
        const adopted = yield* hub.nextInbound
        assert.strictEqual(adopted.text, 'anyone there?')
        assert.deepStrictEqual(adopted.moved, { url: 'https://discord.com/channels/guild-1/thread-b' })
        const moved = yield* callTo(hub.discord.calls, call => call.path === '/channels/thread-b/messages' && /moved to another/u.test(contentOf(call)))
        assert.isDefined(moved)

        // The peer, back, is told the conversation left it, and gets none of its messages.
        const back = yield* hub.pull('peer-b')
        assert.deepStrictEqual(back.events, [])
        assert.deepStrictEqual(back.moved, ['thread-b'])
      }),
    ),
  )

  it.live('a slash command in a peer’s thread is acknowledged here and answered with the peer’s reply', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const hub = yield* hubServer({ scope: yield* Effect.scope })
        yield* hub.post(peerWatch('peer-b', 0, [{ place: 'thread-b', kind: 'mirror' }]))
        yield* hub.gateway.dispatch({
          t: 'INTERACTION_CREATE',
          s: 2,
          d: {
            id: 'i-b',
            token: 'interaction-token',
            type: 2,
            guild_id: 'guild-1',
            channel_id: 'thread-b',
            member: { user: { id: 'discord-owner' } },
            data: { name: 'model', options: [{ name: 'model', type: 3, value: 'opus' }] },
          },
        })
        const deferred = yield* callTo(hub.discord.calls, call => call.path === '/interactions/i-b/interaction-token/callback')
        assert.deepStrictEqual(deferred.body, { type: 5, data: { flags: 64 } })
        const events = yield* hub.pullUntil('peer-b', each => each.length === 1)
        assert.deepInclude(events[0], { _tag: 'Command' })
        yield* hub.post({ _tag: 'Answer', id: 'i-b', text: 'b set opus' })
        const answered = yield* callTo(hub.discord.calls, call => call.path === '/webhooks/app-1/interaction-token/messages/@original')
        assert.deepStrictEqual(answered.body, { content: 'b set opus', allowed_mentions: { parse: [] } })
      }),
    ),
  )

  it.live('a lock-path server keeps its single listener and serves no hub', () =>
    Effect.gen(function* () {
      const gateway = yield* fakeGateway
      const discord = yield* fakeDiscord([], fakeChannel())
      const adapter = yield* discordAdapter({
        token: Redacted.make('test-bot-token'),
        guildId: 'guild-1',
        channelId: 'channel-1',
        instance: testInstance(),
        socket: gateway.socket,
        baseUrl: discord.baseUrl,
      }).pipe(Effect.provide(FetchHttpClient.layer))
      assert.isUndefined(adapter.hub)
    }),
  )
})
