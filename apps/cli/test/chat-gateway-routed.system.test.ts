import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, Exit, FileSystem, Layer, Option, Path, Schedule, Schema, Scope, Stream } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Socket } from 'effect/socket'

/**
 * VISION §6 item 34 across real processes (multiplayer M60, D146/D147 PROPOSED): two `notre serve` processes share one
 * Discord bot. A holds the bot's Gateway (`transport: gateway`, `routing: routed`) and routes for both; B pulls from A
 * (`transport: relay`, `relayUrl: http://A/chat-bridge/relay`) and takes no lock. Against Discord's REST API and Gateway
 * on loopback sockets in this process: a new post goes to the available server with the higher priority, its thread's
 * replies stay with it, a message for it while it is down waits (with the waiting line) and reaches it when it is back,
 * and a conversation it leaves too long moves to A, which reads the thread's earlier messages before it answers.
 */

const entry = new URL('../src/main.ts', import.meta.url)

/**
 * The side ports this checkout's gates give a pair of servers: fixed, because each server's relay address names the
 * other's, and a configured port is what a person sets too.
 */
const hubPort = 7385
const peerPort = 7386

/** Discord ids are digits: one guild, its bridged channel, the person who owns the bot, the bot and its application. */
const guild = '200000000000000001'
const channel = '200000000000000002'
const owner = '200000000000000003'
const bot = '200000000000000004'
const application = '200000000000000005'

/** How long a conversation waits for its offline server before it moves: past B's restart, short of the test budget. */
const failoverMs = 30_000

const waitingLine = 'A message is waiting here'
const movedLine = 'This conversation moved to another NOTREcode server'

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

/** The chat-bridge settings that set the two servers apart: how each reaches the platform, and which one a new post prefers. */
interface Routing {
  readonly routingPriority: number
  readonly transport: 'gateway' | 'relay'
  readonly gatewayUrl?: string
  readonly relayUrl?: string
  readonly routedFailoverMs?: number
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

/** The messages of `server`'s notrecode thread that holds `text`, or undefined while none does. */
const holding = (server: Server, text: string) =>
  Effect.gen(function* () {
    const listed = yield* notre(server, ['threads', 'list', '--json'])
    const ids = [...new Set([...listed.matchAll(/"id":\s*"([0-9a-f-]{36})"/gu)].map(match => match[1] ?? ''))]
    const pages = yield* Effect.forEach(ids, id => notre(server, ['threads', 'messages', id, '--json']))

    return pages.find(page => page.includes(text))
  })

const HubStatus = Schema.Struct({
  servers: Schema.Int,
  routed: Schema.Array(Schema.Struct({ server: Schema.String, online: Schema.Boolean, pending: Schema.Int })),
})

/** One `notre` command on a home, its stdout. */
const notre = (server: Server, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = yield* Path.Path
    const main = yield* path.fromFileUrl(entry)
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [main, ...args], {
            cwd: server.project,
            env: server.env,
            extendEnv: true,
            stdin: 'ignore',
            killSignal: 'SIGKILL',
          }),
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        assert.strictEqual(Number(exitCode), 0, `notre ${args.join(' ')} on ${server.name}: ${stderr}`)
        return stdout
      }),
    )
  })

describe('two notre serve processes on one Discord bot, one holding its Gateway (M60)', () => {
  it.live(
    'a new post goes to one server, its thread stays there, waits while it is down, and moves with its earlier messages',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-gateway-routed-' })
        const discord = yield* fakeDiscord
        const gateway = yield* fakeGateway
        const relayToken = 'relay-token-m60'

        const installation = (name: 'A' | 'B', settings: Routing, answer: string) =>
          Effect.gen(function* () {
            const home = path.join(root, name, 'home')
            const project = path.join(root, name, 'project')
            yield* fs.makeDirectory(home, { recursive: true })
            yield* fs.makeDirectory(project, { recursive: true })
            // Each server answers every turn with its own name, so a post in Discord says which server ran it.
            const script = path.join(root, name, 'turns.json')
            yield* fs.writeFileString(script, JSON.stringify(Array.from({ length: 20 }, () => ({ text: [answer] }))))
            yield* fs.writeFileString(
              path.join(home, 'config.json'),
              JSON.stringify({
                server: { host: '127.0.0.1', port: name === 'A' ? hubPort : peerPort, tokens: [] },
                plugins: {
                  builtin: {
                    // The bridge's turns run on its Discord profile; pointing that profile at the scripted model keeps them offline.
                    'agent-loop': { config: { agents: [{ id: 'didi', model: 'scripted/default' }] } },
                    'chat-bridge': {
                      enabled: true,
                      config: { discordGuild: guild, discordChannel: channel, discordApi: discord.baseUrl, prompters: 'all', routing: 'routed', ...settings },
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
                NOTRECODE_SECRET_DISCORD_BOT_TOKEN: 'bot-token-m60',
                NOTRECODE_SECRET_CHAT_BRIDGE_RELAY_TOKEN: relayToken,
              },
            } satisfies Server
          })
        const a = yield* installation(
          'A',
          { transport: 'gateway', gatewayUrl: gateway.url, routingPriority: 1, routedFailoverMs: failoverMs },
          'Answered by server A.',
        )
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
        const bOnline = (online: boolean) => Effect.map(status, read => (read !== undefined && (read.servers === 1) === online ? read : undefined))
        const postedIn = (place: string, text: string, count = 1) =>
          Effect.sync(() => (discord.posted(place).filter(each => each.includes(text)).length >= count ? discord.posted(place) : undefined))

        // Each server's process lives in a scope of its own, forked from the test's: closing it is B going down, and a
        // failed or timed-out run still closes every one.
        const testScope = yield* Effect.scope
        const scopeA = yield* Scope.fork(testScope)
        yield* serve(a, scopeA)
        yield* eventually(
          Effect.sync(() => (gateway.sessions.size === 1 ? true : undefined)),
          'A never held the Gateway',
          both,
        )
        yield* eventually(status, 'A never served the relay route with its Gateway held', both)
        let scopeB = yield* Scope.fork(testScope)
        yield* serve(b, scopeB)
        yield* eventually(bOnline(true), 'B never pulled from A', both)
        // The bot has one Gateway connection however many servers answer: B pulls from A and takes no lock.
        assert.strictEqual(gateway.identified.count, 1, 'only A identified on the Gateway')
        const relayRefused = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${hubPort}/chat-bridge/relay/relay/status`, { headers: { authorization: 'Bearer wrong' } }).then(response => response.status),
        )
        assert.strictEqual(relayRefused, 401, 'the relay route refuses a server without the relay token')

        // A new post: B is available with the higher priority, so B opens its thread and answers; A answers nothing.
        const post = discord.human(channel, 'Plan the release notes')
        yield* gateway.dispatch(post)
        const thread = post.id
        yield* eventually(postedIn(thread, 'Answered by server B.'), 'B never answered the new post', both)
        assert.notInclude(discord.posted(thread).join('\n'), 'Answered by server A.', 'only one server answered the post')

        // A reply in that thread reaches the server that owns its conversation.
        yield* gateway.dispatch(discord.human(thread, 'Add the migration notes too'))
        yield* eventually(postedIn(thread, 'Answered by server B.', 2), 'B never answered the reply in its thread', both)

        // B goes down: its next message waits, the thread says so once, and B answers it when it is back.
        yield* Scope.close(scopeB, Exit.void)
        yield* eventually(bOnline(false), 'A never saw B go offline', both, '60 seconds')
        yield* gateway.dispatch(discord.human(thread, 'And the upgrade steps'))
        yield* eventually(postedIn(thread, waitingLine), 'A never said the message was waiting for B', both)
        scopeB = yield* Scope.fork(testScope)
        yield* serve(b, scopeB)
        // Back, B reads the thread since its last seen message as any listener does after an outage, so the message lands
        // in its conversation and waits there as the one catch-up turn the owner is offered; the held event is acked.
        yield* eventually(holding(b, 'And the upgrade steps'), 'B never got the message that waited for it', both, '90 seconds')
        yield* eventually(
          Effect.map(status, read => (read !== undefined && read.servers === 1 && read.routed.every(each => each.pending === 0) ? read : undefined)),
          'the hub kept B’s waiting message after B was back',
          both,
        )
        assert.notInclude(discord.posted(thread).join('\n'), 'Answered by server A.', 'A answered nothing in B’s conversation')

        // B goes down for longer than the failover window: the conversation moves to A, which reads what was said first.
        yield* Scope.close(scopeB, Exit.void)
        yield* eventually(bOnline(false), 'A never saw B go offline the second time', both, '60 seconds')
        const moved = discord.human(thread, 'Who owns the rollback plan?')
        yield* gateway.dispatch(moved)
        yield* eventually(postedIn(thread, movedLine), 'the conversation never moved to A', both, '90 seconds')
        yield* eventually(postedIn(thread, 'Answered by server A.'), 'A never answered the moved conversation', both, '60 seconds')
        assert.isTrue(
          discord.calls.some(call => call.method === 'GET' && call.path.startsWith(`/channels/${thread}/messages?before=${moved.id}`)),
          'A read the thread’s earlier messages, up to the moved one',
        )

        // A's own copy of the conversation starts with what was said before it moved, then the moved message.
        const adopted = yield* eventually(holding(a, 'Who owns the rollback plan?'), 'A has no thread with the moved message', both)
        assert.include(adopted, 'Earlier in this Discord thread, before it moved to this server:')
        assert.include(adopted, 'josselin: Plan the release notes', 'the post that opened the thread, kept in the parent channel')
        assert.isBelow(
          adopted.indexOf('josselin: Plan the release notes'),
          adopted.indexOf('josselin: Add the migration notes too'),
          'the opening post comes first',
        )
        assert.include(adopted, 'josselin: Add the migration notes too')
        assert.include(adopted, 'josselin: And the upgrade steps')
        assert.include(adopted, 'Answered by server B.')
        assert.isBelow(adopted.indexOf('Earlier in this Discord thread'), adopted.indexOf('Who owns the rollback plan?'), 'the digest comes first')
        assert.strictEqual(gateway.identified.count, 1, 'A held the one Gateway connection throughout')
        yield* Scope.close(scopeA, Exit.void)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two `notre serve` processes from source, B started twice more, a presence window waited out twice and a failover
    // window once: a little over a minute.
    420_000,
  )
})
