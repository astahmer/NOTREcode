import { DatabaseSync } from 'node:sqlite'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { assert, describe, it } from '@effect/vitest'
import type { ChatChannelCommand, ChatCommand, ChatHandlers, ChatInbound, ChatPress } from '@notrecode/chat-bridge/contracts'
import { Clock, Effect, Exit, Layer, Queue, Redacted, Schedule, Scope } from 'effect'
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { type HubSql, slackAdapter } from '../src/adapter.ts'
import {
  commandBody,
  deliver,
  deliverForm,
  eventBody,
  fakeBot,
  fakeChannel,
  fakeSigningSecret,
  fakeSlack,
  type FakeSlack,
  fakeTeam,
  fakeToken,
  pressBody,
} from './fake-slack.ts'

/**
 * Multiplayer M66 (VISION §6 item 34): several NOTREcode servers on one Slack app. Slack sends every event to the one
 * Request URL, so the server behind it (the hub, `routing: routed`) checks each signature and routes the event with the
 * Discord hub's router: a thread's messages to the server that owns its conversation, a new channel post to one
 * available server, an offline server's events held until it pulls again. The other servers pull over the relay
 * protocol. A button press is acknowledged at once and answered at its `response_url` by the owner; a slash command is
 * answered inside Slack's three seconds, or acknowledged and answered at its `response_url`.
 *
 * Slack is a loopback fixture, the router's SQLite in memory, the hub's relay route a loopback HTTP server.
 */
const database = (): HubSql => {
  const db = new DatabaseSync(':memory:')
  return {
    exec: (query, ...bindings) => {
      const statement = db.prepare(query)
      const rows = statement.columns().length > 0 ? statement.all(...bindings) : (statement.run(...bindings), [])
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
const hubMirror = `${fakeChannel}/1690000001.000100`
const peerMirror = `${fakeChannel}/1690000002.000100`

/** What one server's bridge was handed, each in its own queue. */
const recorder = Effect.gen(function* () {
  const messages = yield* Queue.unbounded<ChatInbound>()
  const commands = yield* Queue.unbounded<ChatCommand>()
  const presses = yield* Queue.unbounded<ChatPress>()
  const channelCommands = yield* Queue.unbounded<ChatChannelCommand>()
  const handlers = (mirror: string): ChatHandlers => ({
    guilds: [],
    places: Effect.succeed([{ place: mirror, guild: fakeTeam, kind: 'mirror' as const }]),
    ready: () => Effect.void,
    message: message => Queue.offer(messages, message).pipe(Effect.asVoid),
    command: command => Effect.as(Queue.offer(commands, command), { _tag: 'Reply', text: `set ${command.value}` } as const),
    press: press => Effect.as(Queue.offer(presses, press), { _tag: 'Update', text: `approved by ${press.authorName ?? press.authorId}` } as const),
    channelCommand: command => Effect.as(Queue.offer(channelCommands, command), `status from ${mirror === peerMirror ? 'the peer' : 'the hub'}`),
  })
  const next = <A>(queue: Queue.Queue<A>) => Queue.take(queue).pipe(Effect.timeout('6 seconds'))
  return {
    handlers,
    nextMessage: next(messages),
    nextCommand: next(commands),
    nextPress: next(presses),
    nextChannelCommand: next(channelCommands),
    idle: Effect.map(Effect.all([Queue.size(messages), Queue.size(presses), Queue.size(channelCommands)]), sizes => sizes.every(size => size === 0)),
  }
})

const slackOptions = (slack: FakeSlack) => ({
  token: Redacted.make(fakeToken),
  signingSecret: Redacted.make(fakeSigningSecret),
  channelId: fakeChannel,
  baseUrl: slack.url,
})

/** The hub: it receives Slack's deliveries and serves the relay on a loopback port, as `/chat-bridge/relay` does. */
const hubServer = (slack: FakeSlack, scope: Scope.Scope, presenceMs: number, failoverMs = 0) =>
  Effect.gen(function* () {
    const adapter = yield* slackAdapter({
      ...slackOptions(slack),
      hub: { sql: database(), server: { id: 'hub', priority: 0 }, token: Redacted.make(relayToken), presenceMs, tickMs: 25, failoverMs },
    }).pipe(Effect.provide(FetchHttpClient.layer))
    const hub = adapter.hub
    if (hub === undefined) return yield* Effect.die('a routed Slack server serves the relay')
    const context = yield* Layer.build(NodeHttpServer.layerTest)
    const url = yield* Effect.gen(function* () {
      yield* HttpServer.serveEffect(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const address = new URL(request.url, 'http://fixture')
          const answer = yield* hub({
            method: request.method,
            path: address.pathname.slice('/chat-bridge/relay'.length),
            query: Object.fromEntries(address.searchParams),
            ...(typeof request.headers.authorization === 'string' ? { authorization: request.headers.authorization } : {}),
            body: yield* request.text.pipe(Effect.orElseSucceed(() => '')),
          })
          return HttpServerResponse.text(answer.body, { status: answer.status, contentType: answer.contentType })
        }),
      )
      return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
    }).pipe(Effect.provideContext(context))
    const bridge = yield* recorder
    yield* adapter.listen(bridge.handlers(hubMirror)).pipe(Scope.provide(scope))
    return { adapter, bridge, relayUrl: `${url}/chat-bridge/relay` }
  }).pipe(Effect.provideService(Scope.Scope, scope))

/** A peer: no Request URL of its own, it pulls the hub's relay every 50 ms; higher priority, so new posts go to it. */
const peerServer = (slack: FakeSlack, relayUrl: string, scope: Scope.Scope, token = relayToken) =>
  Effect.gen(function* () {
    const adapter = yield* slackAdapter({
      ...slackOptions(slack),
      relay: { url: relayUrl, token: Redacted.make(token), routed: { id: 'peer', priority: 5 }, pullIntervalMs: 50 },
    }).pipe(Effect.provide(FetchHttpClient.layer))
    const bridge = yield* recorder
    yield* adapter.listen(bridge.handlers(peerMirror)).pipe(Scope.provide(scope))
    return { adapter, bridge }
  })

/** The hub's view of the servers: the peer counts once it pulled. */
const peerOnline = (relayUrl: string, online: boolean) =>
  Effect.gen(function* () {
    const response = yield* Effect.promise(() => fetch(`${relayUrl}/relay/status`, { headers: { authorization: `Bearer ${relayToken}` } }))
    const status = (yield* Effect.promise(() => response.json())) as { readonly servers: number }
    return status.servers > 0 === online ? yield* Effect.void : yield* Effect.fail('not yet')
  }).pipe(Effect.retry(Schedule.spaced('25 millis')), Effect.timeout('6 seconds'))

const reply = (slack: FakeSlack, place: string, user: string, text: string) => slack.say({ user, text, thread: place.split('/')[1] })

describe('Slack routed across servers (M66)', () => {
  it.live('routes each message to the server that holds it and each new post to one available server', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const hub = yield* hubServer(slack, yield* Effect.scope, 2_000)
        const peer = yield* peerServer(slack, hub.relayUrl, yield* Effect.scope)
        yield* peerOnline(hub.relayUrl, true)

        const post = yield* slack.say({ user: 'U0ADA', text: 'a new question' })
        assert.strictEqual((yield* deliver(hub.adapter, post)).status, 200)
        const routed = yield* peer.bridge.nextMessage
        assert.strictEqual(routed.id, `${fakeChannel}/${post.ts}`, 'the new post went to the available server with the higher priority')
        assert.strictEqual(routed.authorName, 'Ada Lovelace', 'named by the hub, which read users.info')

        // The thread opened from that post carries its id, so the post's server keeps it.
        const followUp = yield* reply(slack, `${fakeChannel}/${post.ts}`, 'U0GRACE', 'and a follow-up')
        yield* deliver(hub.adapter, followUp)
        assert.strictEqual((yield* peer.bridge.nextMessage).text, 'and a follow-up')

        const own = yield* reply(slack, hubMirror, 'U0ADA', 'for the hub')
        yield* deliver(hub.adapter, own)
        assert.strictEqual((yield* hub.bridge.nextMessage).text, 'for the hub', 'the hub’s own conversation stays on the hub')
        const theirs = yield* reply(slack, peerMirror, 'U0ADA', 'for the peer')
        yield* deliver(hub.adapter, theirs)
        assert.strictEqual((yield* peer.bridge.nextMessage).place, peerMirror)
        assert.isTrue(yield* hub.bridge.idle, 'the hub handled none of the peer’s messages')

        const unsigned = yield* hub.adapter.receive?.({ headers: { 'content-type': 'application/json' }, body: eventBody(own) }) ?? Effect.die('no receive')
        assert.strictEqual(unsigned.status, 401, 'an unsigned delivery is refused before any routing')
        const wrong = yield* Effect.promise(() => fetch(`${hub.relayUrl}/relay/status`, { headers: { authorization: 'Bearer not-the-token' } }))
        assert.strictEqual(wrong.status, 401, 'a relay token that does not match is refused')
      }),
    ),
  )

  it.live('a press on the peer’s thread is acknowledged at once and answered at its response_url by the peer', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const hub = yield* hubServer(slack, yield* Effect.scope, 2_000)
        const peer = yield* peerServer(slack, hub.relayUrl, yield* Effect.scope)
        yield* peerOnline(hub.relayUrl, true)
        const question = { channel: fakeChannel, ts: '1690000002.000200', thread_ts: peerMirror.split('/')[1] ?? '', text: 'Approve?' }
        const started = yield* Clock.currentTimeMillis
        const acked = yield* deliverForm(hub.adapter, pressBody({ fake: slack, user: 'U0ADA', message: question, button: 'notre:run:r1:approve:k' }))
        assert.strictEqual(acked.status, 200)
        assert.isBelow((yield* Clock.currentTimeMillis) - started, 1_000, 'acknowledged at once, far inside three seconds')
        const press = yield* peer.bridge.nextPress
        assert.strictEqual(press.place, peerMirror)
        assert.strictEqual(press.authorName, 'Ada Lovelace', 'the peer names who pressed')
        const answered = yield* slack.nextResponse
        assert.deepStrictEqual(answered.body, { replace_original: true, text: 'approved by Ada Lovelace' })
        assert.isTrue(yield* hub.bridge.idle)
      }),
    ),
  )

  it.live('a slash command goes to the server a new post would and is answered inside Slack’s three seconds', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const hub = yield* hubServer(slack, yield* Effect.scope, 2_000)
        const peer = yield* peerServer(slack, hub.relayUrl, yield* Effect.scope)
        yield* peerOnline(hub.relayUrl, true)
        const started = yield* Clock.currentTimeMillis
        const answer = yield* deliverForm(hub.adapter, commandBody({ fake: slack, user: 'U0ADA', text: 'status' }))
        assert.isBelow((yield* Clock.currentTimeMillis) - started, 3_000, 'Slack hears back within three seconds')
        assert.strictEqual(answer.status, 200)
        const command = yield* peer.bridge.nextChannelCommand
        assert.strictEqual(command.authorName, 'Ada Lovelace')
        const said = JSON.parse(answer.body) as { readonly text: string }
        const line = said.text.startsWith('Working on it') ? ((yield* slack.nextResponse).body as { readonly text: string }).text : said.text
        assert.strictEqual(line, 'status from the peer')
      }),
    ),
  )

  it.live('a thread command in the peer’s thread reaches the peer, which answers it privately', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const hub = yield* hubServer(slack, yield* Effect.scope, 2_000)
        const peer = yield* peerServer(slack, hub.relayUrl, yield* Effect.scope)
        yield* peerOnline(hub.relayUrl, true)
        const typed = yield* reply(slack, peerMirror, 'U0ADA', `<@${fakeBot}> effort high`)
        yield* deliver(hub.adapter, typed)
        const command = yield* peer.bridge.nextCommand
        assert.deepStrictEqual([command.name, command.value, command.place, command.authorId], ['effort', 'high', peerMirror, 'U0ADA'])
        const shown = yield* slack.nextEphemeral
        assert.deepStrictEqual(shown, { channel: fakeChannel, user: 'U0ADA', thread_ts: peerMirror.split('/')[1] ?? '', text: 'set high' })
        assert.isTrue(yield* peer.bridge.idle, 'not handed over as a message')
      }),
    ),
  )

  it.live('an offline server’s messages wait, with one waiting line, and reach it when it is back', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const hub = yield* hubServer(slack, yield* Effect.scope, 300)
        const first = yield* Scope.make()
        yield* peerServer(slack, hub.relayUrl, first)
        yield* peerOnline(hub.relayUrl, true)
        yield* Scope.close(first, Exit.void)
        yield* peerOnline(hub.relayUrl, false)

        yield* deliver(hub.adapter, yield* reply(slack, peerMirror, 'U0ADA', 'are you there?'))
        const line = yield* slack.nextPost
        assert.strictEqual(line.thread_ts, peerMirror.split('/')[1], 'said in the thread')
        assert.include(line.text, 'waiting')
        yield* deliver(hub.adapter, yield* reply(slack, peerMirror, 'U0GRACE', 'hello?'))
        assert.isTrue(yield* hub.bridge.idle, 'the hub kept them for their server')

        const back = yield* peerServer(slack, hub.relayUrl, yield* Effect.scope)
        assert.strictEqual((yield* back.bridge.nextMessage).text, 'are you there?')
        assert.strictEqual((yield* back.bridge.nextMessage).text, 'hello?')
        const lines = slack.messages.filter(message => message.bot_id !== undefined && message.text.includes('waiting'))
        assert.strictEqual(lines.length, 1, 'one waiting line per outage')
      }),
    ),
  )

  it.live('a conversation whose server stays offline past routedFailoverMs moves to an available one, saying so', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const slack = yield* fakeSlack
        const hub = yield* hubServer(slack, yield* Effect.scope, 300, 400)
        const first = yield* Scope.make()
        yield* peerServer(slack, hub.relayUrl, first)
        yield* peerOnline(hub.relayUrl, true)
        yield* Scope.close(first, Exit.void)
        yield* peerOnline(hub.relayUrl, false)

        yield* deliver(hub.adapter, yield* reply(slack, peerMirror, 'U0ADA', 'anyone?'))
        assert.include((yield* slack.nextPost).text, 'waiting')
        const moved = yield* hub.bridge.nextMessage
        assert.deepStrictEqual([moved.place, moved.text], [peerMirror, 'anyone?'], 'the waiting message reaches the server it moved to')
        assert.strictEqual(moved.moved?.url, `https://slack.com/app_redirect?channel=${fakeChannel}`, 'flagged moved, with where its history is')
        const said = yield* slack.nextPost
        assert.strictEqual(said.thread_ts, peerMirror.split('/')[1])
        assert.include(said.text, 'moved to another NOTREcode server')

        yield* deliver(hub.adapter, yield* reply(slack, peerMirror, 'U0ADA', 'still there?'))
        assert.strictEqual((yield* hub.bridge.nextMessage).text, 'still there?', 'the next message goes to the new server')
      }),
    ),
  )
})
