import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Duration, Effect, Exit, FileSystem, Layer, Option, Path, Schedule, Schema, Scope, Stream } from 'effect'
import { Mac, SecureRandom } from 'effect/crypto'
import { Hex } from 'effect/encoding'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Socket } from 'effect/socket'

/**
 * VISION §6 items 24 and 34 across real processes (multiplayer M70, D166/D167 PROPOSED): two `notre serve` processes
 * share one installation that bridges Discord and Slack at once (`chat-bridge.platforms: [discord, slack]`). A holds the
 * bot's Discord Gateway and is the server Slack's one Request URL reaches (`routing: routed`); it routes both platforms
 * with one hub. B pulls both from A in one loop (`transport: relay`, `relayUrl: http://127.0.0.1:A/chat-bridge/relay`).
 * Against Discord's REST API and Gateway and Slack's Web API on loopback sockets in this process: a new Discord post
 * and a new Slack post each go to the available server with the higher priority, their threads' replies stay with it,
 * and A, which hears both, answers neither.
 */

const entry = new URL('../src/main.ts', import.meta.url)
/** Under the checkout, never the system temp directory: each server's home and project live here for the run. */
const scratch = new URL('../../../node_modules/.tmp/', import.meta.url)

/** The side ports this checkout's gates give a pair of servers: fixed, because B's relay address names A's. */
const hubPort = 7385
const peerPort = 7395

/** Discord ids are digits: one guild, its bridged channel, the person who owns the bot, the bot and its application. */
const guild = '200000000000000001'
const channel = '200000000000000002'
const owner = '200000000000000003'
const bot = '200000000000000004'
const application = '200000000000000005'

/** Slack's ids: one workspace, its bridged channel, the bot, a person, and the app's secrets. */
const team = 'T0TEAM'
const slackChannel = 'C0NOTRE'
const slackBot = 'U0BOT'
const person = 'U0ADA'
const signingSecret = 'signing-secret-m70'
const botToken = 'xoxb-m70'

interface StoredMessage {
  readonly id: string
  readonly channel_id: string
  readonly guild_id: string
  readonly type: number
  content: string
  readonly author: { readonly id: string; readonly username: string; readonly bot?: boolean }
  readonly message_reference?: { readonly channel_id: string; readonly message_id: string; readonly guild_id: string }
}

/**
 * Discord's REST API on a loopback socket, every channel kept in memory: the bot's user and application, posting,
 * editing, deleting and pinning messages (the single-listener lock lives in the bridged channel), history pages
 * (`after`, `before`, `limit`, newest first), a thread opened from a post (its id is the post's, and it starts with
 * Discord's empty starter line pointing at the post, as on Discord), and command registration. Every call is recorded
 * with its query, so the test reads what each server asked.
 */
const fakeDiscord = Effect.gen(function* () {
  const messages: Array<StoredMessage> = []
  const calls: Array<{ readonly method: string; readonly path: string }> = []
  const ids = { next: 300_000_000_000_000_000n }
  const pinned = new Set<string>()
  const nextId = () => {
    ids.next += 1n
    return String(ids.next)
  }
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const baseUrl = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, 'http://fixture')
        calls.push({ method: request.method, path: `${url.pathname}${url.search}` })
        const body = Option.getOrUndefined(yield* Effect.option(request.json))

        const content = typeof body === 'object' && body !== null && 'content' in body ? String(body.content) : ''
        const path = url.pathname
        if (path === '/users/@me') return HttpServerResponse.jsonUnsafe({ id: bot, username: 'notre' })
        if (path === '/users/@me/guilds') return HttpServerResponse.jsonUnsafe([{ id: guild, name: 'Team' }])
        if (path === '/oauth2/applications/@me') return HttpServerResponse.jsonUnsafe({ id: application, owner: { id: owner }, team: null })
        if (path.startsWith(`/applications/${application}/guilds/`)) return HttpServerResponse.jsonUnsafe([])
        if (path.startsWith('/interactions/') || path.startsWith('/webhooks/')) return HttpServerResponse.empty({ status: 204 })
        const pins = /^\/channels\/([^/]+)\/messages\/pins(?:\/([^/]+))?$/u.exec(path)
        if (pins !== null) {
          if (pins[2] !== undefined) {
            pinned.add(pins[2])
            return HttpServerResponse.empty({ status: 204 })
          }
          const items = messages.filter(message => message.channel_id === pins[1] && pinned.has(message.id)).toReversed()
          return HttpServerResponse.jsonUnsafe({ items: items.map(message => ({ message })), has_more: false })
        }
        const thread = /^\/channels\/([^/]+)\/messages\/([^/]+)\/threads$/u.exec(path)
        if (thread !== null) {
          const [, parent = '', post = ''] = thread
          // Discord opens the thread with an empty starter line pointing at the post, which stays in the parent channel.
          if (!messages.some(message => message.channel_id === post))
            messages.push({
              id: nextId(),
              channel_id: post,
              guild_id: guild,
              type: 21,
              content: '',
              author: { id: bot, username: 'notre', bot: true },
              message_reference: { channel_id: parent, message_id: post, guild_id: guild },
            })
          return HttpServerResponse.jsonUnsafe({ id: post, guild_id: guild, parent_id: parent, type: 11, name: 'thread' })
        }
        const one = /^\/channels\/([^/]+)\/messages\/([^/]+)$/u.exec(path)
        if (one !== null) {
          const index = messages.findIndex(message => message.channel_id === one[1] && message.id === one[2])
          const found = messages[index]
          if (found === undefined) return HttpServerResponse.jsonUnsafe({ code: 10008, message: 'Unknown Message' }, { status: 404 })
          if (request.method === 'DELETE') {
            messages.splice(index, 1)
            return HttpServerResponse.empty({ status: 204 })
          }
          if (request.method === 'PATCH') found.content = content
          return HttpServerResponse.jsonUnsafe(found)
        }
        const list = /^\/channels\/([^/]+)\/messages$/u.exec(path)
        if (list !== null && request.method === 'POST') {
          const message = { id: nextId(), channel_id: list[1] ?? '', guild_id: guild, type: 0, content, author: { id: bot, username: 'notre', bot: true } }
          messages.push(message)
          return HttpServerResponse.jsonUnsafe(message)
        }
        if (list !== null && request.method === 'GET') {
          const after = url.searchParams.get('after')
          const before = url.searchParams.get('before')
          const limit = Number(url.searchParams.get('limit') ?? '50')
          const inChannel = messages.filter(message => message.channel_id === list[1])
          const page =
            after !== null
              ? inChannel.filter(message => BigInt(message.id) > BigInt(after)).slice(0, limit)
              : before !== null
                ? inChannel.filter(message => BigInt(message.id) < BigInt(before)).slice(-limit)
                : inChannel.slice(-limit)
          return HttpServerResponse.jsonUnsafe(page.toReversed())
        }
        if (/^\/channels\/[^/]+$/u.test(path)) return HttpServerResponse.jsonUnsafe({ id: path.split('/')[2], type: 11 })
        return HttpServerResponse.jsonUnsafe({ code: 0, message: 'Unknown' }, { status: 404 })
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  /** A person's message, kept in its channel the way Discord keeps it, so a later history read finds it. */
  const human = (place: string, content: string) => {
    const message = { id: nextId(), channel_id: place, guild_id: guild, type: 0, content, author: { id: owner, username: 'josselin' } }
    messages.push(message)
    return message
  }
  /** What the bot posted in `place`, oldest first. */
  const posted = (place: string) => messages.filter(message => message.channel_id === place && message.author.bot === true).map(message => message.content)
  return { baseUrl, calls, human, posted }
})

/** A frame the bot's connection sends the Gateway: its opcode is all the fake reads. */
const decodeFrame = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ op: Schema.Number })))

/**
 * Discord's Gateway on a loopback WebSocket: hello, then READY for whoever identifies, then every dispatch the test sends
 * to each identified session. Counting sessions is how the test sees that only one server holds the bot's Gateway.
 */
const fakeGateway = Effect.gen(function* () {
  const server = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1' })
  const sessions = new Set<(text: string) => Effect.Effect<void, Socket.SocketError>>()
  const identified = { count: 0 }
  const sequence = { s: 0 }
  yield* Effect.forkScoped(
    server
      .run(socket =>
        Effect.scoped(
          Effect.gen(function* () {
            // The reader first: a server-side socket's writer waits until something reads it.
            const pull = yield* Socket.readerString(socket)
            const writer = yield* socket.writer
            const send = (text: string) => writer.write(text)
            yield* send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
            const handle = (text: string) =>
              Effect.gen(function* () {
                const frame = decodeFrame(text)
                if (frame.op === 1) return yield* send(JSON.stringify({ op: 11 }))
                if (frame.op !== 2) return
                identified.count += 1
                sequence.s += 1
                yield* send(
                  JSON.stringify({
                    op: 0,
                    t: 'READY',
                    s: sequence.s,
                    d: { user: { id: bot, username: 'notre' }, application: { id: application }, session_id: 'session' },
                  }),
                )
                sessions.add(send)
              })
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- frames are answered in arrival order
            yield* Effect.gen(function* () {
              while (true) for (const text of yield* pull) yield* handle(text)
            }).pipe(Effect.ensuring(Effect.sync(() => sessions.delete(send))))
          }),
        ),
      )
      .pipe(Effect.ignore),
  )
  const address = server.address
  if (address._tag !== 'InetAddressV4') return yield* Effect.die(new Error(`expected an IPv4 address, got ${address._tag}`))

  /** One `MESSAGE_CREATE` to every session, as Discord sends a guild message to the bot's connection. */
  const dispatch = (message: StoredMessage) =>
    Effect.forEach(
      [...sessions],
      send => {
        sequence.s += 1
        return send(JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: sequence.s, d: { ...message, tts: false, mentions: [] } })).pipe(Effect.ignore)
      },
      { discard: true },
    )
  return { url: `ws://127.0.0.1:${address.port}/?v=10&encoding=json`, dispatch, identified, sessions }
})

interface SlackMessage {
  readonly channel: string
  readonly ts: string
  readonly thread_ts?: string
  readonly user: string
  readonly bot_id?: string
  readonly text: string
}

const utf8 = new TextEncoder()

/** A request body the fake reads fields from: a JSON object, or nothing for any other body. */
const decodeJsonObject = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/**
 * Slack's Web API on a loopback socket, the channel kept in memory: who the bot is, people, posting (in a thread or
 * not), private lines, links, a thread's replies and the channel's history, and answers at a `response_url`.
 */
const fakeSlack = Effect.gen(function* () {
  const messages: Array<SlackMessage> = []
  const ephemerals: Array<{ readonly user: string; readonly thread_ts?: string; readonly text: string }> = []
  const responses: Array<{ readonly text: string }> = []
  let clock = Math.floor((yield* Clock.currentTimeMillis) / 1_000)
  const nextTs = () => `${++clock}.000100`
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const url = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const address = new URL(request.url, 'http://fixture')
        const read = request.method === 'POST' ? Option.getOrUndefined(yield* Effect.option(request.json)) : undefined
        const body = Option.getOrElse(decodeJsonObject(read), (): Schema.JsonObject => ({}))
        const field = (name: string) => {
          const value = body[name]
          return typeof value === 'string' ? value : undefined
        }
        const params = Object.fromEntries(address.searchParams)
        const json = HttpServerResponse.jsonUnsafe
        if (address.pathname.startsWith('/respond/')) {
          responses.push({ text: field('text') ?? '' })
          return HttpServerResponse.text('ok')
        }
        if (request.headers.authorization !== `Bearer ${botToken}`) return json({ ok: false, error: 'invalid_auth' })
        switch (address.pathname) {
          case '/auth.test':
            return json({ ok: true, team_id: team, team: 'Notre Slack', user: 'notrebot', user_id: slackBot })
          case '/users.info':
            return json({ ok: true, user: { id: params.user, name: 'ada', profile: { display_name: 'Ada Lovelace', real_name: 'Ada King' } } })
          case '/chat.postMessage': {
            const thread = field('thread_ts')
            const message = {
              channel: slackChannel,
              ts: nextTs(),
              ...(thread === undefined ? {} : { thread_ts: thread }),
              user: slackBot,
              bot_id: 'B0BOT',
              text: field('text') ?? '',
            }
            messages.push(message)
            return json({ ok: true, channel: slackChannel, ts: message.ts, message })
          }
          case '/chat.postEphemeral': {
            const thread = field('thread_ts')
            ephemerals.push({ user: field('user') ?? '', ...(thread === undefined ? {} : { thread_ts: thread }), text: field('text') ?? '' })
            return json({ ok: true, message_ts: nextTs() })
          }
          case '/chat.getPermalink':
            return json({ ok: true, permalink: `https://notre.slack.test/archives/${params.channel}/p${(params.message_ts ?? '').replace('.', '')}` })
          case '/conversations.replies': {
            const root = messages.filter(message => message.ts === params.ts && message.thread_ts === undefined)
            const replies = messages.filter(
              message => message.thread_ts === params.ts && (params.oldest === undefined || Number(message.ts) > Number(params.oldest)),
            )
            return json({ ok: true, messages: [...root, ...replies], response_metadata: { next_cursor: '' } })
          }
          case '/conversations.history':
            return json({
              ok: true,
              messages: messages
                .filter(message => message.thread_ts === undefined && (params.oldest === undefined || Number(message.ts) > Number(params.oldest)))
                .toReversed(),
            })
          case '/users.conversations':
            return json({ ok: true, channels: [{ id: slackChannel, name: 'notrecode', is_member: true }], response_metadata: { next_cursor: '' } })
          default:
            return json({ ok: false, error: 'unknown_method' })
        }
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  /** A person's post as Slack keeps it, in the channel or in the thread `thread` names. */
  const say = (text: string, thread?: string) => {
    const message = { channel: slackChannel, ts: nextTs(), user: person, text, ...(thread === undefined ? {} : { thread_ts: thread }) }
    messages.push(message)
    return message
  }
  /** What the bot posted in the thread under `root`. */
  const posted = (root: string) => messages.filter(message => message.thread_ts === root && message.bot_id !== undefined).map(message => message.text)
  return { url, say, posted, ephemerals, responses }
})

/** Slack's signature over one body, as the Request URL checks it: `v0=` and the HMAC of `v0:<timestamp>:<body>`. */
const signed = (body: string, contentType: string) =>
  Effect.gen(function* () {
    const timestamp = String(Math.floor((yield* Clock.currentTimeMillis) / 1_000))
    const mac = yield* Mac.Mac
    const key = yield* Mac.key(Mac.hmacSha256, utf8.encode(signingSecret))
    const tag = yield* mac.sign(key, utf8.encode(`v0:${timestamp}:${body}`))

    return { 'content-type': contentType, 'x-slack-request-timestamp': timestamp, 'x-slack-signature': `v0=${Hex.encode(tag)}` }
  }).pipe(Effect.provide(Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))))

/** Slack delivering to A's one Request URL: a message event (JSON) or a slash command (a form). */
const toRequestUrl = (body: string, contentType: string) =>
  Effect.gen(function* () {
    const headers = yield* signed(body, contentType)
    const started = yield* Clock.currentTimeMillis
    const answer = yield* Effect.tryPromise(async () => {
      const response = await fetch(`http://127.0.0.1:${hubPort}/chat-bridge/events/slack`, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(10_000),
      })
      return { status: response.status, text: await response.text() }
    })
    const ended = yield* Clock.currentTimeMillis

    return { ...answer, ms: ended - started }
  })

const deliver = (message: SlackMessage) =>
  toRequestUrl(
    JSON.stringify({
      team_id: team,
      api_app_id: 'A0APP',
      type: 'event_callback',
      event_id: `Ev${message.ts.replace('.', '')}`,
      event_time: Math.floor(Number(message.ts)),
      event: { type: 'message', ...message, event_ts: message.ts, channel_type: 'channel' },
    }),
    'application/json',
  )

/** The chat-bridge settings that set the two servers apart: how each reaches the platform, and which one a new post prefers. */
interface Routing {
  readonly routingPriority: number
  readonly transport: 'gateway' | 'relay'
  readonly gatewayUrl?: string
  readonly relayUrl?: string
}

interface Server {
  readonly name: 'A' | 'B'
  readonly home: string
  readonly project: string
  readonly env: Record<string, string>
  readonly log: { text: string }
}

/** `notre serve` on one home, its output kept for the failure message, until `scope` closes (a real SIGKILL). */
const serve = (server: Server, scope: Scope.Scope) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = yield* Path.Path
    const main = yield* path.fromFileUrl(entry)
    const child = yield* spawner
      .spawn(
        ChildProcess.make(process.execPath, [main, 'serve', '--no-hot'], {
          cwd: server.project,
          env: server.env,
          extendEnv: true,
          stdin: 'ignore',
          killSignal: 'SIGKILL',
        }),
      )
      .pipe(Scope.provide(scope))
    const keep = (stream: Stream.Stream<Uint8Array, unknown>) =>
      stream.pipe(
        Stream.decodeText,
        Stream.runForEach(chunk => Effect.sync(() => (server.log.text = `${server.log.text}${chunk}`.slice(-20_000)))),
        Effect.ignore,
        Effect.forkIn(scope),
      )
    yield* keep(child.stdout)
    yield* keep(child.stderr)
  })

/** Reads `read` until it gives a value; past `timeout` the failure carries both servers' latest output. */
const eventually = <A, E, R>(
  read: Effect.Effect<A | undefined, E, R>,
  message: string,
  servers: ReadonlyArray<Server>,
  timeout: Duration.Input = '60 seconds',
) =>
  read.pipe(
    Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: (value): value is A => value !== undefined }),
    Effect.timeoutOption(timeout),
    Effect.flatMap(found =>
      Option.isSome(found) && found.value !== undefined
        ? Effect.succeed(found.value)
        : Effect.die(new Error(`${message}\n${servers.map(each => `--- ${each.name} ---\n${each.log.text.slice(-4_000)}`).join('\n')}`)),
    ),
  )

const HubStatus = Schema.Struct({
  servers: Schema.Int,
  routed: Schema.Array(Schema.Struct({ server: Schema.String, online: Schema.Boolean, pending: Schema.Int })),
})

describe('two notre serve processes on one installation bridging Discord and Slack, routed by one hub (M70)', () => {
  it.live(
    'a Discord post and a Slack post each reach the server that should answer them, through one hub and one pull loop',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const base = yield* path.fromFileUrl(scratch)
        yield* fs.makeDirectory(base, { recursive: true })
        const root = yield* fs.makeTempDirectoryScoped({ directory: base, prefix: 'notrecode-both-routed-' })
        const discord = yield* fakeDiscord
        const gateway = yield* fakeGateway
        const slack = yield* fakeSlack
        const relayToken = 'relay-token-m70'

        const installation = (name: 'A' | 'B', settings: Routing, answer: string) =>
          Effect.gen(function* () {
            const home = path.join(root, name, 'home')
            const project = path.join(root, name, 'project')
            yield* fs.makeDirectory(home, { recursive: true })
            yield* fs.makeDirectory(project, { recursive: true })
            // Each server answers every turn with its own name, so a post on either platform says which server ran it.
            const script = path.join(root, name, 'turns.json')
            yield* fs.writeFileString(script, JSON.stringify(Array.from({ length: 20 }, () => ({ text: [answer] }))))
            yield* fs.writeFileString(
              path.join(home, 'config.json'),
              JSON.stringify({
                server: { host: '127.0.0.1', port: name === 'A' ? hubPort : peerPort, tokens: [] },
                plugins: {
                  builtin: {
                    'agent-loop': { config: { agents: [{ id: 'didi', model: 'scripted/default' }] } },
                    'chat-bridge': {
                      enabled: true,
                      config: {
                        platforms: ['discord', 'slack'],
                        discordGuild: guild,
                        discordChannel: channel,
                        discordApi: discord.baseUrl,
                        slackChannel,
                        slackApi: slack.url,
                        prompters: 'all',
                        routing: 'routed',
                        ...settings,
                      },
                    },
                  },
                },
              }),
            )

            return {
              name,
              home,
              project,
              log: { text: '' },
              env: {
                NOTRECODE_HOME: home,
                NOTRECODE_PROJECT: project,
                NOTRECODE_SCRIPTED_MODEL: script,
                NOTRECODE_SECRET_DISCORD_BOT_TOKEN: 'bot-token-m70',
                NOTRECODE_SECRET_SLACK_BOT_TOKEN: botToken,
                NOTRECODE_SECRET_SLACK_SIGNING_SECRET: signingSecret,
                NOTRECODE_SECRET_CHAT_BRIDGE_RELAY_TOKEN: relayToken,
              },
            } satisfies Server
          })
        const a = yield* installation('A', { transport: 'gateway', gatewayUrl: gateway.url, routingPriority: 1 }, 'Answered by server A.')
        const b = yield* installation(
          'B',
          { transport: 'relay', relayUrl: `http://127.0.0.1:${hubPort}/chat-bridge/relay`, routingPriority: 2 },
          'Answered by server B.',
        )
        const both = [a, b]

        /** The hub's own view of the servers it routes for, read with the relay token as B reads it. */
        const status = Effect.tryPromise(async () => {
          const response = await fetch(`http://127.0.0.1:${hubPort}/chat-bridge/relay/relay/status`, {
            headers: { authorization: `Bearer ${relayToken}` },
            signal: AbortSignal.timeout(3_000),
          })
          return response.status === 200 ? Schema.decodeUnknownSync(HubStatus)(await response.json()) : undefined
        }).pipe(Effect.orElseSucceed(() => undefined))
        const bOnline = Effect.map(status, read => (read !== undefined && read.servers === 1 ? read : undefined))
        const postedOnDiscord = (place: string, text: string, count = 1) =>
          Effect.sync(() => (discord.posted(place).filter(each => each.includes(text)).length >= count ? discord.posted(place) : undefined))
        const postedOnSlack = (thread: string, text: string, count = 1) =>
          Effect.sync(() => (slack.posted(thread).filter(each => each.includes(text)).length >= count ? slack.posted(thread) : undefined))

        const testScope = yield* Effect.scope
        const scopeA = yield* Scope.fork(testScope)
        yield* serve(a, scopeA)
        yield* eventually(
          Effect.sync(() => (gateway.sessions.size === 1 ? true : undefined)),
          'A never held the Gateway',
          both,
        )
        yield* eventually(status, 'A never served the relay route', both)
        const scopeB = yield* Scope.fork(testScope)
        yield* serve(b, scopeB)
        yield* eventually(bOnline, 'B never pulled from A', both)
        assert.strictEqual(gateway.identified.count, 1, 'only A identified on the Gateway')

        // A new Discord post: B is available with the higher priority, so B opens its Discord thread and answers.
        const discordPost = discord.human(channel, 'Plan the release notes')
        yield* gateway.dispatch(discordPost)
        yield* eventually(postedOnDiscord(discordPost.id, 'Answered by server B.'), 'B never answered the new Discord post', both)

        // A new Slack post, delivered to A's one Request URL: it reaches B the same way, through the same hub.
        const slackPost = slack.say('Draft the changelog')
        assert.strictEqual((yield* deliver(slackPost)).status, 200)
        yield* eventually(postedOnSlack(slackPost.ts, 'Answered by server B.'), 'B never answered the new Slack post', both)

        // Each thread's replies stay with the server that owns its conversation, on each platform.
        yield* gateway.dispatch(discord.human(discordPost.id, 'Add the migration notes too'))
        yield* deliver(slack.say('Add the upgrade steps too', slackPost.ts))
        yield* eventually(postedOnDiscord(discordPost.id, 'Answered by server B.', 2), 'B never answered the reply in its Discord thread', both)
        yield* eventually(postedOnSlack(slackPost.ts, 'Answered by server B.', 2), 'B never answered the reply in its Slack thread', both)

        // A hears both platforms and routes them, but answered neither conversation; nothing waited for anyone.
        assert.notInclude(discord.posted(discordPost.id).join('\n'), 'Answered by server A.')
        assert.notInclude(slack.posted(slackPost.ts).join('\n'), 'Answered by server A.')
        yield* eventually(
          Effect.map(status, read => (read !== undefined && read.routed.every(each => each.pending === 0) ? read : undefined)),
          'the hub kept a routed event after B handled it',
          both,
        )
        // One pull loop on B: one routed server, not one per platform.
        assert.strictEqual((yield* status)?.servers, 1)
        yield* Scope.close(scopeB, Exit.void)
        yield* Scope.close(scopeA, Exit.void)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two `notre serve` processes from source, each answering one turn per platform twice.
    300_000,
  )
})
