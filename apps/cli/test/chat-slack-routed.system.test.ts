import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Duration, Effect, Exit, FileSystem, Layer, Option, Path, Schedule, Schema, Scope, Stream } from 'effect'
import { Mac, SecureRandom } from 'effect/crypto'
import { Hex } from 'effect/encoding'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * VISION §6 items 24 and 34 across real processes (multiplayer M66, D158/D159 PROPOSED): two `notre serve` processes
 * share one Slack app. Slack's one Request URL reaches A (`routing: routed`), which checks each signature and routes;
 * B has no Request URL and pulls from A (`transport: relay`, `relayUrl: http://127.0.0.1:A/chat-bridge/relay`). Against
 * Slack's Web API on a loopback socket in this process: a new post goes to the available server with the higher
 * priority, its thread stays with it, a thread command there is answered privately by it, a slash command is answered
 * inside Slack's three seconds, and a message for it while it is down waits (with the waiting line) until it is back.
 */

const entry = new URL('../src/main.ts', import.meta.url)
/** Under the checkout, never the system temp directory: each server's home and project live here for the run. */
const scratch = new URL('../../../node_modules/.tmp/', import.meta.url)

/** The side ports this checkout's gates give a pair of servers: fixed, because B's relay address names A's. */
const hubPort = 7385
const peerPort = 7386

const team = 'T0TEAM'
const channel = 'C0NOTRE'
const bot = 'U0BOT'
const person = 'U0ADA'
const signingSecret = 'signing-secret-m66'
const botToken = 'xoxb-m66'

const waitingLine = 'A message is waiting here'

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

/** What A answers a slash command with, at once: the line Slack shows. */
const SlashAnswer = Schema.fromJsonString(Schema.Struct({ text: Schema.String }))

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
            return json({ ok: true, team_id: team, team: 'Notre Slack', user: 'notrebot', user_id: bot })
          case '/users.info':
            return json({ ok: true, user: { id: params.user, name: 'ada', profile: { display_name: 'Ada Lovelace', real_name: 'Ada King' } } })
          case '/chat.postMessage': {
            const thread = field('thread_ts')
            const message = {
              channel,
              ts: nextTs(),
              ...(thread === undefined ? {} : { thread_ts: thread }),
              user: bot,
              bot_id: 'B0BOT',
              text: field('text') ?? '',
            }
            messages.push(message)
            return json({ ok: true, channel, ts: message.ts, message })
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
            return json({ ok: true, channels: [{ id: channel, name: 'notrecode', is_member: true }], response_metadata: { next_cursor: '' } })
          default:
            return json({ ok: false, error: 'unknown_method' })
        }
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  /** A person's post as Slack keeps it, in the channel or in the thread `thread` names. */
  const say = (text: string, thread?: string) => {
    const message = { channel, ts: nextTs(), user: person, text, ...(thread === undefined ? {} : { thread_ts: thread }) }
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
  readonly transport?: 'relay'
  readonly relayUrl?: string
}

interface Server {
  readonly name: 'A' | 'B'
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

/** The messages of `server`'s notrecode thread that holds `text`, or undefined while none does. */
const holding = (server: Server, text: string) =>
  Effect.gen(function* () {
    const listed = yield* notre(server, ['threads', 'list', '--json'])
    const ids = [...new Set([...listed.matchAll(/"id":\s*"([0-9a-f-]{36})"/gu)].map(match => match[1] ?? ''))]
    const pages = yield* Effect.forEach(ids, id => notre(server, ['threads', 'messages', id, '--json']))

    return pages.find(page => page.includes(text))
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

const HubStatus = Schema.Struct({ servers: Schema.Int, routed: Schema.Array(Schema.Struct({ server: Schema.String, pending: Schema.Int })) })

describe('two notre serve processes on one Slack app, one behind its Request URL (M66)', () => {
  it.live(
    'a new post goes to one server, its thread and thread commands stay there, and its messages wait while it is down',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const base = yield* path.fromFileUrl(scratch)
        yield* fs.makeDirectory(base, { recursive: true })
        const root = yield* fs.makeTempDirectoryScoped({ directory: base, prefix: 'notrecode-slack-routed-' })
        const slack = yield* fakeSlack
        const relayToken = 'relay-token-m66'

        const installation = (name: 'A' | 'B', settings: Routing, answer: string) =>
          Effect.gen(function* () {
            const home = path.join(root, name, 'home')
            const project = path.join(root, name, 'project')
            yield* fs.makeDirectory(home, { recursive: true })
            yield* fs.makeDirectory(project, { recursive: true })
            // Each server answers every turn with its own name, so a post in Slack says which server ran it.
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
                      config: { platform: 'slack', slackChannel: channel, slackApi: slack.url, prompters: 'all', routing: 'routed', ...settings },
                    },
                  },
                },
              }),
            )

            return {
              name,
              project,
              log: { text: '' },
              env: {
                NOTRECODE_HOME: home,
                NOTRECODE_PROJECT: project,
                NOTRECODE_SCRIPTED_MODEL: script,
                NOTRECODE_SECRET_SLACK_BOT_TOKEN: botToken,
                NOTRECODE_SECRET_SLACK_SIGNING_SECRET: signingSecret,
                NOTRECODE_SECRET_CHAT_BRIDGE_RELAY_TOKEN: relayToken,
              },
            } satisfies Server
          })
        const a = yield* installation('A', { routingPriority: 1 }, 'Answered by server A.')
        const b = yield* installation(
          'B',
          { transport: 'relay', relayUrl: `http://127.0.0.1:${hubPort}/chat-bridge/relay`, routingPriority: 2 },
          'Answered by server B.',
        )
        const both = [a, b]

        const status = Effect.tryPromise(async () => {
          const response = await fetch(`http://127.0.0.1:${hubPort}/chat-bridge/relay/relay/status`, {
            headers: { authorization: `Bearer ${relayToken}` },
            signal: AbortSignal.timeout(3_000),
          })
          return response.status === 200 ? Schema.decodeUnknownSync(HubStatus)(await response.json()) : undefined
        }).pipe(Effect.orElseSucceed(() => undefined))
        const bOnline = (online: boolean) => Effect.map(status, read => (read !== undefined && (read.servers === 1) === online ? read : undefined))
        const postedIn = (thread: string, text: string, count = 1) =>
          Effect.sync(() => (slack.posted(thread).filter(each => each.includes(text)).length >= count ? slack.posted(thread) : undefined))

        const testScope = yield* Effect.scope
        const scopeA = yield* Scope.fork(testScope)
        yield* serve(a, scopeA)
        yield* eventually(status, 'A never served the relay route while listening for Slack', both)
        let scopeB = yield* Scope.fork(testScope)
        yield* serve(b, scopeB)
        yield* eventually(bOnline(true), 'B never pulled from A', both)
        const refused = yield* Effect.promise(() =>
          fetch(`http://127.0.0.1:${hubPort}/chat-bridge/relay/relay/status`, { headers: { authorization: 'Bearer wrong' } }).then(response => response.status),
        )
        assert.strictEqual(refused, 401, 'the relay route refuses a server without the relay token')

        // A new post: B is available with the higher priority, so B opens its thread and answers; A answers nothing.
        const post = slack.say('Plan the release notes')
        assert.strictEqual((yield* deliver(post)).status, 200)
        const thread = post.ts
        yield* eventually(postedIn(thread, 'Answered by server B.'), 'B never answered the new post', both)
        yield* deliver(slack.say('Add the migration notes too', thread))
        yield* eventually(postedIn(thread, 'Answered by server B.', 2), 'B never answered the reply in its thread', both)

        // A thread command in B's thread: B sets it and answers privately; nothing is mirrored as a message.
        yield* deliver(slack.say(`<@${bot}> effort high`, thread))
        const shown = yield* eventually(
          Effect.sync(() => slack.ephemerals.find(each => each.thread_ts === thread)),
          'the thread command was never answered',
          both,
        )
        assert.deepStrictEqual(shown, { user: person, thread_ts: thread, text: 'Next turns here use high.' })

        // A slash command reaches the server a new post would and is answered inside Slack's three seconds.
        const command = new URLSearchParams({
          team_id: team,
          channel_id: channel,
          user_id: person,
          user_name: 'ada',
          command: '/notre',
          text: 'status',
          response_url: `${slack.url}/respond/status`,
          trigger_id: 'trigger-status',
        }).toString()
        const answered = yield* toRequestUrl(command, 'application/x-www-form-urlencoded')
        assert.strictEqual(answered.status, 200)
        assert.isBelow(answered.ms, 3_000, 'Slack hears back within three seconds')
        const line = Schema.decodeUnknownSync(SlashAnswer)(answered.text).text
        if (line.startsWith('Working on it'))
          yield* eventually(
            Effect.sync(() => (slack.responses.length > 0 ? slack.responses : undefined)),
            'the late status never followed',
            both,
          )

        // B goes down: its next message waits, the thread says so once, and B gets it when it is back.
        yield* Scope.close(scopeB, Exit.void)
        yield* eventually(bOnline(false), 'A never saw B go offline', both)
        yield* deliver(slack.say('And the upgrade steps', thread))
        yield* eventually(postedIn(thread, waitingLine), 'A never said the message was waiting for B', both)
        scopeB = yield* Scope.fork(testScope)
        yield* serve(b, scopeB)
        yield* eventually(holding(b, 'And the upgrade steps'), 'B never got the message that waited for it', both, '90 seconds')
        yield* eventually(
          Effect.map(status, read => (read !== undefined && read.servers === 1 && read.routed.every(each => each.pending === 0) ? read : undefined)),
          'the hub kept B’s waiting message after B was back',
          both,
        )
        assert.notInclude(slack.posted(thread).join('\n'), 'Answered by server A.', 'A answered nothing in B’s conversation')
        assert.strictEqual(slack.posted(thread).filter(each => each.includes(waitingLine)).length, 1, 'one waiting line per outage')
        yield* Scope.close(scopeB, Exit.void)
        yield* Scope.close(scopeA, Exit.void)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two `notre serve` processes from source, B started once more and a presence window waited out once.
    300_000,
  )
})
