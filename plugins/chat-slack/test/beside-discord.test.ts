import { DatabaseSync } from 'node:sqlite'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { assert, describe, it } from '@effect/vitest'
import type { ChatHandlers, ChatInbound } from '@notrecode/chat-bridge/contracts'
import { type HubSql, makeRelayPeer, makeRoutedHub, Router } from '@notrecode/chat-discord/contracts'
import { Effect, Layer, Queue, Redacted, Schedule, Scope } from 'effect'
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { TestClock } from 'effect/testing'
import { discordAdapter } from '../../chat-discord/src/adapter.ts'
import { fakeGateway, messageCreate } from '../../chat-discord/test/fake-gateway.ts'
import { fakeChannel as fakeDiscordChannel, fakeDiscord, testInstance } from '../../chat-discord/test/fake-rest.ts'
import { slackAdapter } from '../src/adapter.ts'
import { deliver, fakeChannel, fakeSigningSecret, fakeSlack, type FakeSlack, fakeTeam, fakeToken } from './fake-slack.ts'

/**
 * Multiplayer M70 (VISION §6 items 24 and 34): one installation bridging Discord and Slack at once, routed across
 * several NOTREcode servers. One hub holds the bot's Discord Gateway and is the server Slack's Request URL reaches; it
 * routes both platforms' events with one router whose claims are keyed by platform and conversation, so a Discord thread
 * and a Slack channel that happen to share an id never take each other's messages. A peer bridging both pulls them in
 * one loop and hands each event to its own platform's listener.
 *
 * Discord's Gateway is in memory, its REST API and Slack's Web API loopback fixtures, the router's SQLite in memory, the
 * hub's relay route a loopback HTTP server.
 */
const database = (): HubSql & { readonly db: DatabaseSync } => {
  const db = new DatabaseSync(':memory:')
  return {
    db,
    exec: (query, ...bindings) => {
      const statement = db.prepare(query)
      const rows = statement.columns().length > 0 ? statement.all(...bindings) : (statement.run(...bindings), [])
      // SAFETY: node:sqlite returns each row as a plain object keyed by column name.
      return { toArray: () => rows as Array<Record<string, unknown>> }
    },
    transaction: body => {
      db.exec('BEGIN')
      try {
        const result = body()
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
}

const relayToken = 'relay-secret'
const hubSlackMirror = `${fakeChannel}/1690000001.000100`
const peerSlackMirror = `${fakeChannel}/1690000002.000100`
/** The hub's own Discord thread carries the Slack channel's id: only a platform-qualified claim keeps them apart. */
// oxlint-disable-next-line antislop/no-passthrough-variable -- the name says which side of the collision this id plays
const hubDiscordThread = fakeChannel

/** What one server's bridge on one platform was handed. */
const recorder = (mirror: { readonly place: string; readonly guild: string }) =>
  Effect.gen(function* () {
    const messages = yield* Queue.unbounded<ChatInbound>()
    const handlers: ChatHandlers = {
      guilds: [],
      places: Effect.succeed([{ place: mirror.place, guild: mirror.guild, kind: 'mirror' as const }]),
      ready: () => Effect.void,
      message: message => Queue.offer(messages, message).pipe(Effect.asVoid),
      command: () => Effect.succeed({ _tag: 'Reply', text: 'set' } as const),
      press: () => Effect.succeed({ _tag: 'Reply', text: 'pressed' } as const),
      channelCommand: () => Effect.succeed('status'),
    }

    return { handlers, next: Queue.take(messages).pipe(Effect.timeout('6 seconds')), idle: Effect.map(Queue.size(messages), size => size === 0) }
  })

const slackOptions = (slack: FakeSlack) => ({
  token: Redacted.make(fakeToken),
  signingSecret: Redacted.make(fakeSigningSecret),
  channelId: fakeChannel,
  baseUrl: slack.url,
})

/** Every relay request the hub was sent, as its route saw it. */
interface Seen {
  readonly method: string
  readonly path: string
  readonly body: string
}

/** The hub: Discord's Gateway holder and Slack's Request URL at once, with one router and one relay route. */
const hubServer = (slack: FakeSlack, scope: Scope.Scope) =>
  Effect.gen(function* () {
    const sql = database()
    const hub = yield* makeRoutedHub({
      options: { sql, server: { id: 'hub', priority: 0 }, token: Redacted.make(relayToken), presenceMs: 60_000, tickMs: 25 },
      platforms: ['discord', 'slack'],
    })
    const gateway = yield* fakeGateway
    const discord = yield* fakeDiscord([], fakeDiscordChannel())
    const discordSide = yield* discordAdapter({
      token: Redacted.make('test-bot-token'),
      guildId: 'guild-1',
      channelId: 'channel-1',
      instance: testInstance('/scratch/hub'),
      socket: gateway.socket,
      baseUrl: discord.baseUrl,
      lease: { ttlMs: 10_000, renewMs: 50 },
      routedHub: hub,
    }).pipe(Effect.provide(FetchHttpClient.layer))
    const slackSide = yield* slackAdapter({ ...slackOptions(slack), routedHub: hub }).pipe(Effect.provide(FetchHttpClient.layer))
    const seen: Array<Seen> = []
    const context = yield* Layer.build(NodeHttpServer.layerTest)
    const url = yield* Effect.gen(function* () {
      yield* HttpServer.serveEffect(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const address = new URL(request.url, 'http://fixture')
          const body = yield* request.text.pipe(Effect.orElseSucceed(() => ''))
          const path = address.pathname.slice('/chat-bridge/relay'.length)
          seen.push({ method: request.method, path, body })
          const answer = yield* hub.serve({
            method: request.method,
            path,
            query: Object.fromEntries(address.searchParams),
            ...(typeof request.headers.authorization === 'string' ? { authorization: request.headers.authorization } : {}),
            body,
          })

          return HttpServerResponse.text(answer.body, { status: answer.status, contentType: answer.contentType })
        }),
      )
      return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
    }).pipe(Effect.provideContext(context))
    const onDiscord = yield* recorder({ place: hubDiscordThread, guild: 'guild-1' })
    const onSlack = yield* recorder({ place: hubSlackMirror, guild: fakeTeam })
    yield* discordSide.listen(onDiscord.handlers).pipe(Scope.provide(scope))
    yield* slackSide.listen(onSlack.handlers).pipe(Scope.provide(scope))
    yield* gateway.hello(60_000)
    yield* gateway.next
    yield* gateway.dispatch({ t: 'READY', s: 1, d: { user: { id: 'bot-1', username: 'notrebot' }, application: { id: 'app-1' } } })

    return { sql, gateway, slackSide, onDiscord, onSlack, seen, relayUrl: `${url}/chat-bridge/relay` }
  }).pipe(Effect.provideService(Scope.Scope, scope))

/** The peer: Discord and Slack both reach it through the hub, in one pull loop; higher priority, so new posts go to it. */
const peerServer = (slack: FakeSlack, relayUrl: string, scope: Scope.Scope, token = relayToken) =>
  Effect.gen(function* () {
    const relay = { url: relayUrl, token: Redacted.make(token), routed: { id: 'peer', priority: 5 }, pullIntervalMs: 50 }
    const peer = yield* makeRelayPeer({ ...relay, platforms: ['discord', 'slack'] })
    const discord = yield* fakeDiscord([], fakeDiscordChannel())
    const discordSide = yield* discordAdapter({
      token: Redacted.make('test-bot-token'),
      guildId: 'guild-1',
      channelId: 'channel-1',
      instance: testInstance('/scratch/peer'),
      baseUrl: discord.baseUrl,
      relay,
      relayPeer: peer,
    }).pipe(Effect.provide(FetchHttpClient.layer))
    const slackSide = yield* slackAdapter({ ...slackOptions(slack), relay, relayPeer: peer }).pipe(Effect.provide(FetchHttpClient.layer))
    const onDiscord = yield* recorder({ place: 'thread-peer', guild: 'guild-1' })
    const onSlack = yield* recorder({ place: peerSlackMirror, guild: fakeTeam })
    yield* discordSide.listen(onDiscord.handlers).pipe(Scope.provide(scope))
    yield* slackSide.listen(onSlack.handlers).pipe(Scope.provide(scope))

    return { onDiscord, onSlack, discordSide, slackSide }
  })

/** The router's claims and watch list for one server, as stored. */
const watchedBy = (sql: ReturnType<typeof database>, server: string) =>
  sql.db
    .prepare('SELECT place FROM routed_watch WHERE server = ? ORDER BY place')
    .all(server)
    .map(row => String(row['place']))

/** The peer's watch list reached the hub with both platforms' places in it. */
const peerWatching = (sql: ReturnType<typeof database>) =>
  Effect.suspend(() => (watchedBy(sql, 'peer').length >= 4 ? Effect.void : Effect.fail('not yet'))).pipe(
    Effect.retry(Schedule.spaced('25 millis')),
    Effect.timeout('6 seconds'),
  )

describe('Slack routed beside Discord on one installation (M70)', () => {
  it.live('one hub routes a Discord message and a Slack message, each to the server that should answer it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const hub = yield* hubServer(slack, yield* Effect.scope)
        const peer = yield* peerServer(slack, hub.relayUrl, yield* Effect.scope)
        yield* peerWatching(hub.sql)

        // One table, keyed by platform and conversation: Discord's places bare (as the Worker keeps them), Slack's qualified.
        assert.deepStrictEqual(watchedBy(hub.sql, 'peer'), ['channel-1', 'slack:C0NOTRE', `slack:${peerSlackMirror}`, 'thread-peer'])
        assert.deepStrictEqual(watchedBy(hub.sql, 'hub'), ['C0NOTRE', 'channel-1', 'slack:C0NOTRE', `slack:${hubSlackMirror}`])

        // A new Discord post in the shared channel: the peer is first by priority.
        yield* hub.gateway.dispatch({ t: 'MESSAGE_CREATE', s: 2, d: messageCreate({ id: '801', channel: 'channel-1', content: 'a Discord question' }) })
        const fromDiscord = yield* peer.onDiscord.next
        assert.strictEqual(fromDiscord.text, 'a Discord question')

        // A new Slack post in the Slack channel, whose id is also the hub's own Discord thread: it is still a new post.
        const post = yield* slack.say({ user: 'U0ADA', text: 'a Slack question' })
        assert.strictEqual((yield* deliver(hub.slackSide, post)).status, 200)
        const fromSlack = yield* peer.onSlack.next
        assert.strictEqual(fromSlack.id, `${fakeChannel}/${post.ts}`)

        // The hub's own conversations on both platforms stay on the hub, handled by the one loop it runs.
        yield* hub.gateway.dispatch({ t: 'MESSAGE_CREATE', s: 3, d: messageCreate({ id: '802', channel: hubDiscordThread, content: 'hub on Discord' }) })
        assert.strictEqual((yield* hub.onDiscord.next).text, 'hub on Discord')
        const own = yield* slack.say({ user: 'U0ADA', text: 'hub on Slack', thread: hubSlackMirror.split('/')[1] })
        yield* deliver(hub.slackSide, own)
        assert.strictEqual((yield* hub.onSlack.next).text, 'hub on Slack')

        assert.isTrue(yield* hub.onDiscord.idle)
        assert.isTrue(yield* hub.onSlack.idle)
        assert.isTrue(yield* peer.onDiscord.idle, 'the Slack post never reached the peer’s Discord listener')

        // One pull loop on the peer: every watch list it sent names both platforms' places, never one platform alone.
        const watches = hub.seen.filter(each => each.method === 'POST' && each.body.includes('"Watch"'))
        assert.isAbove(watches.length, 0)
        for (const each of watches) {
          assert.include(each.body, '"channel-1"')
          assert.include(each.body, `"${fakeChannel}"`)
        }
      }),
    ),
  )

  it.live('a router written before M70 keeps its Slack claims once the hub keys them by platform', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const sql = database()
        // An M66 router: the peer's Slack mirror claimed under its bare place.
        Router.migrate(sql)
        Router.watch(sql, { server: 'peer', priority: 0, places: [{ place: peerSlackMirror, guild: fakeTeam, kind: 'mirror' }], now: 1 })
        const adapter = yield* slackAdapter({
          ...slackOptions(slack),
          hub: { sql, server: { id: 'hub', priority: 0 }, token: Redacted.make(relayToken), presenceMs: 60_000, tickMs: 25 },
        }).pipe(Effect.provide(FetchHttpClient.layer))
        const onHub = yield* recorder({ place: hubSlackMirror, guild: fakeTeam })
        yield* adapter.listen(onHub.handlers)
        assert.deepStrictEqual(watchedBy(sql, 'peer'), [`slack:${peerSlackMirror}`])

        const reply = yield* slack.say({ user: 'U0ADA', text: 'for the peer', thread: peerSlackMirror.split('/')[1] })
        yield* deliver(adapter, reply)
        const held = yield* Effect.suspend(() => {
          const rows = sql.db.prepare('SELECT body FROM routed_outbox WHERE server = ?').all('peer')
          return rows.length > 0 ? Effect.succeed(String(rows[0]?.['body'])) : Effect.fail('not yet')
        }).pipe(Effect.retry(Schedule.spaced('25 millis')), Effect.timeout('6 seconds'))
        assert.include(held, 'for the peer')
        assert.include(held, '"platform":"slack"')
        assert.isTrue(yield* onHub.idle, 'the hub kept it for the peer that owns the conversation')
      }),
    ),
  )

  it.live('a token the hub refuses stops both platforms on the peer, after one refused watch', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const hub = yield* hubServer(slack, yield* Effect.scope)

        // Both adapters sharing one peer report the refusal, so `notre chat-bridge status` names it on each platform.
        const peer = yield* peerServer(slack, hub.relayUrl, yield* Effect.scope, 'not-the-relay-token')
        const [discord, slackState] = yield* Effect.all([peer.discordSide.connection, peer.slackSide.connection]).pipe(
          Effect.flatMap(states => (states.every(state => state.state === 'refused') ? Effect.succeed(states) : Effect.fail('not yet'))),
          Effect.retry(Schedule.spaced('25 millis')),
          Effect.timeout('6 seconds'),
        )
        assert.include(discord.problem ?? '', 'refused the relay token')
        assert.include(slackState.problem ?? '', 'refused the relay token')

        // One session for both: the listener that waited for the loop is told and stops, rather than sending its own watch.
        const watchesBefore = hub.seen.filter(each => each.method === 'POST' && each.body.includes('"Watch"')).length
        const alone = yield* makeRelayPeer({
          url: hub.relayUrl,
          token: Redacted.make('not-the-relay-token'),
          routed: { id: 'peer-2', priority: 5 },
          platforms: ['discord', 'slack'],
          pullIntervalMs: 50,
        })
        const told: Array<string> = []
        const port = (platform: 'discord' | 'slack') => ({
          platform,
          handlers: peer.onDiscord.handlers,
          bot: Effect.succeed('bot-1'),
          places: Effect.succeed([{ place: `${platform}-place`, guild: 'guild-1', kind: 'mirror' as const }]),
          choices: Effect.succeed([]),
          connected: () => Effect.void,
          refused: () => Effect.sync(() => void told.push(platform)),
        })
        yield* Effect.all([alone.run(port('discord')), alone.run(port('slack'))], { concurrency: 'unbounded' }).pipe(
          Effect.timeout('6 seconds'),
          Effect.provide(FetchHttpClient.layer),
        )
        assert.sameMembers(told, ['discord', 'slack'])
        const watches = hub.seen.filter(each => each.method === 'POST' && each.body.includes('"Watch"')).length - watchesBefore
        assert.strictEqual(watches, 1, 'one refused watch for both platforms, not one per platform')
      }),
    ),
  )

  it.effect('an offline peer’s Discord thread and Slack mirror each wait, then move to the hub, each told on its own platform', () =>
    Effect.gen(function* () {
      const sql = database()
      const said: Array<{ readonly platform: string; readonly place: string; readonly line: string }> = []
      const hub = yield* makeRoutedHub({
        options: { sql, server: { id: 'hub', priority: 0 }, token: Redacted.make(relayToken), presenceMs: 10_000, tickMs: 100, failoverMs: 60_000 },
        platforms: ['discord', 'slack'],
      })
      for (const platform of ['discord', 'slack'] as const) {
        yield* hub.register(platform, {
          say: (place, line) => Effect.sync(() => void said.push({ platform, place, line })),
          movedUrl: () => `${platform}-url`,
        })
      }
      const onDiscord = yield* recorder({ place: 'thread-hub', guild: 'guild-1' })
      const onSlack = yield* recorder({ place: hubSlackMirror, guild: fakeTeam })
      // The hub bridges a channel on each platform, which makes it a server a stranded conversation can move to.
      yield* Effect.forkChild(
        hub.run('discord', { handlers: onDiscord.handlers, places: Effect.succeed([{ place: 'channel-1', guild: 'guild-1', kind: 'channel' as const }]) }),
      )
      yield* Effect.forkChild(
        hub.run('slack', { handlers: onSlack.handlers, places: Effect.succeed([{ place: fakeChannel, guild: fakeTeam, kind: 'channel' as const }]) }),
      )
      yield* TestClock.adjust(10)
      const watch = yield* hub.serve({
        method: 'POST',
        path: '/relay',
        query: {},
        authorization: `Bearer ${relayToken}`,
        body: JSON.stringify({
          _tag: 'Watch',
          bot: 'bot-1',
          server: 'peer',
          priority: 5,
          places: [
            { place: peerSlackMirror, guild: fakeTeam, kind: 'mirror', platform: 'slack' },
            { place: 'thread-peer', guild: 'guild-1', kind: 'mirror', platform: 'discord' },
          ],
        }),
      })
      assert.strictEqual(watch.status, 200)

      // The peer goes quiet past its presence window; a reply on each platform waits for it.
      yield* TestClock.adjust(20_000)
      const slackReply: ChatInbound = {
        id: `${fakeChannel}/1690000003.000100`,
        place: peerSlackMirror,
        guild: fakeTeam,
        authorId: 'U0ADA',
        authorName: 'ada',
        text: 'on Slack',
      }
      const discordReply: ChatInbound = { id: '901', place: 'thread-peer', guild: 'guild-1', authorId: 'u-1', authorName: 'ada', text: 'on Discord' }
      yield* hub.message('slack', slackReply, () => Effect.die('the reply belongs to the peer'))
      yield* hub.message('discord', discordReply, () => Effect.die('the reply belongs to the peer'))
      assert.deepStrictEqual(
        said.map(each => [each.platform, each.place]),
        [
          ['slack', peerSlackMirror],
          ['discord', 'thread-peer'],
        ],
        'each waiting line goes to the conversation on its own platform',
      )

      // Past the failover window both move to the hub, each handed to its own platform's listener with its own link.
      yield* TestClock.adjust(70_000)
      // The tick that runs after the window closed is the one that moves them.
      yield* TestClock.adjust(1_000)
      const moved = said.slice(2)
      assert.sameDeepMembers(
        moved.map(each => [each.platform, each.place]),
        [
          ['slack', peerSlackMirror],
          ['discord', 'thread-peer'],
        ],
      )
      for (const each of moved) assert.include(each.line, 'moved to another NOTREcode server')
      assert.deepStrictEqual(yield* onSlack.next, { ...slackReply, moved: { url: 'slack-url' } })
      assert.deepStrictEqual(yield* onDiscord.next, { ...discordReply, moved: { url: 'discord-url' } })
      const owners = sql.db
        .prepare('SELECT place, server FROM routed_owners ORDER BY place')
        .all()
        .map(row => [String(row['place']), String(row['server'])])
      assert.deepStrictEqual(owners, [
        [`slack:${peerSlackMirror}`, 'hub'],
        ['thread-peer', 'hub'],
      ])
    }),
  )
})
