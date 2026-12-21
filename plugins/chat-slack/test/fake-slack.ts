import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import type { ChatAdapter, ChatDeliveryAnswer } from '@notrecode/chat-bridge/contracts'
import { slackSignatureHeader, macLayer } from '@notrecode/chat-slack/signature'
import { Clock, Effect, Layer, Queue, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'

/** The bot token and signing secret every fake answers to; anything else is `invalid_auth` or an unverified delivery. */
export const fakeToken = 'xoxb-test-token'
export const fakeSigningSecret = 'test-signing-secret'
export const fakeTeam = 'T0TEAM'
export const fakeChannel = 'C0NOTRE'
export const fakeBot = 'U0BOT'

/** A real 1x1 PNG: the picture a Slack person uploaded. */
export const fakePicture = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='),
  character => character.charCodeAt(0),
)

export interface FakeMessage {
  readonly channel: string
  readonly ts: string
  readonly thread_ts?: string
  readonly user?: string
  readonly bot_id?: string
  readonly subtype?: string
  readonly text: string
  /** The Block Kit layout a post carried (M59): its buttons, when it asks a question. */
  readonly blocks?: ReadonlyArray<unknown>
}

/** One answer the adapter gave at a `response_url` (M59): an ephemeral line, or a rewrite of the pressed message. */
export interface FakeResponse {
  readonly path: string
  readonly body: Readonly<Record<string, unknown>>
}

export interface FakeCall {
  readonly method: string
  readonly path: string
  readonly authorization: string | undefined
  readonly params: Readonly<Record<string, string>>
  /** A POST's JSON fields as Slack reads them; a GET has none. */
  readonly body: Readonly<Record<string, unknown>>
}

/** A private line `chat.postEphemeral` showed one person (M66): only `user` sees it, in `thread_ts` when set. */
export interface FakeEphemeral {
  readonly channel: string
  readonly user: string
  readonly thread_ts?: string
  readonly text: string
}

/** A Slack person as `users.info` answers: their handle, names and picture. */
export interface FakePerson {
  readonly id: string
  readonly name: string
  readonly profile: { readonly display_name: string; readonly real_name: string; readonly image_72: string; readonly is_custom_image: boolean }
}

const PostBody = Schema.Record(Schema.String, Schema.Unknown)
const decodePostBody = Schema.decodeUnknownEffect(PostBody)

const SectionBlock = Schema.Struct({ type: Schema.Literal('section'), text: Schema.Struct({ text: Schema.String }) })
const decodeSection = Schema.decodeUnknownOption(SectionBlock)

/** How long a Block Kit section's text is, 0 for any other block: Slack caps it at 3000 characters. */
const sectionTextLength = (block: unknown) => {
  const section = decodeSection(block)
  return section._tag === 'Some' ? section.value.text.text.length : 0
}

/**
 * Slack's Web API and image host on a loopback socket: a workspace with one channel, its messages, and two people (Ada,
 * who uploaded a picture, and Grace, who did not). Every call is recorded; a wrong bot token answers `invalid_auth`, as
 * Slack does. Nothing leaves the machine.
 */
export const fakeSlack = Effect.gen(function* () {
  const calls: Array<FakeCall> = []
  const messages: Array<FakeMessage> = []
  const posted = yield* Queue.unbounded<FakeMessage>()
  const responses = yield* Queue.unbounded<FakeResponse>()
  const answered: Array<FakeResponse> = []
  const ephemerals = yield* Queue.unbounded<FakeEphemeral>()
  let clock = 1_700_000_000
  const nextTs = () => `${++clock}.000100`
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const people = new Map<string, FakePerson>()
  const url = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const address = new URL(request.url, 'http://fixture')
        const path = address.pathname
        if (path === '/avatars/U0ADA.png') return HttpServerResponse.uint8Array(fakePicture, { contentType: 'image/png' })
        const body: typeof PostBody.Type =
          request.method === 'POST'
            ? yield* request.json.pipe(
                Effect.flatMap(decodePostBody),
                Effect.orElseSucceed(() => ({})),
              )
            : {}
        const call: FakeCall = {
          method: request.method,
          path,
          authorization: request.headers.authorization,
          params: Object.fromEntries(address.searchParams),
          body,
        }
        const json = HttpServerResponse.jsonUnsafe
        // A `response_url` is its own credential: Slack takes the answer without the bot token.
        if (path.startsWith('/respond/')) {
          const response: FakeResponse = { path, body }
          answered.push(response)
          yield* Queue.offer(responses, response)
          return HttpServerResponse.text('ok')
        }
        calls.push(call)
        if (call.authorization !== `Bearer ${fakeToken}`) return json({ ok: false, error: 'invalid_auth' })
        const params = call.params
        const field = (name: string) => (typeof body[name] === 'string' || typeof body[name] === 'boolean' ? String(body[name]) : undefined)
        switch (path) {
          case '/auth.test':
            return json({ ok: true, team_id: fakeTeam, team: 'Notre Slack', user: 'notrebot', user_id: fakeBot })
          case '/chat.postMessage': {
            const channel = field('channel') ?? ''
            if (channel !== fakeChannel) return json({ ok: false, error: 'not_in_channel' })
            // Slack refuses the whole message when a section's text passes 3000 characters.
            const blocks: ReadonlyArray<unknown> = Array.isArray(body.blocks) ? body.blocks : []
            if (blocks.some(block => sectionTextLength(block) > 3_000)) return json({ ok: false, error: 'invalid_blocks' })
            const threadTs = field('thread_ts')
            const message: FakeMessage = {
              channel,
              ts: nextTs(),
              ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
              bot_id: 'B0BOT',
              user: fakeBot,
              text: field('text') ?? '',
              ...(Array.isArray(body.blocks) ? { blocks: body.blocks } : {}),
            }
            messages.push(message)
            yield* Queue.offer(posted, message)
            return json({ ok: true, channel, ts: message.ts, message })
          }
          case '/chat.postEphemeral': {
            const channel = field('channel') ?? ''
            if (channel !== fakeChannel) return json({ ok: false, error: 'not_in_channel' })
            const threadTs = field('thread_ts')
            yield* Queue.offer(ephemerals, {
              channel,
              user: field('user') ?? '',
              ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
              text: field('text') ?? '',
            })
            return json({ ok: true, message_ts: nextTs() })
          }
          case '/chat.getPermalink':
            return json({ ok: true, permalink: `https://notre.slack.test/archives/${params.channel}/p${(params.message_ts ?? '').replace('.', '')}` })
          case '/conversations.replies': {
            const root = messages.find(message => message.channel === params.channel && message.ts === params.ts)
            const replies = messages.filter(
              message =>
                message.channel === params.channel &&
                message.thread_ts === params.ts &&
                message.ts !== params.ts &&
                (params.oldest === undefined || Number(message.ts) > Number(params.oldest)),
            )
            return json({ ok: true, messages: [...(root === undefined ? [] : [root]), ...replies], response_metadata: { next_cursor: '' } })
          }
          case '/conversations.history':
            return json({
              ok: true,
              messages: messages
                .filter(message => message.channel === params.channel && message.thread_ts === undefined)
                .filter(message => params.oldest === undefined || Number(message.ts) > Number(params.oldest))
                .toReversed(),
            })
          case '/users.info': {
            const person = people.get(params.user ?? '')
            return json(person === undefined ? { ok: false, error: 'user_not_found' } : { ok: true, user: person })
          }
          case '/users.conversations':
            return json({ ok: true, channels: [{ id: fakeChannel, name: 'notrecode', is_member: true }], response_metadata: { next_cursor: '' } })
          default:
            return json({ ok: false, error: 'unknown_method' })
        }
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))
  people.set('U0ADA', {
    id: 'U0ADA',
    name: 'ada',
    profile: { display_name: 'Ada Lovelace', real_name: 'Ada King', image_72: `${url}/avatars/U0ADA.png`, is_custom_image: true },
  })
  people.set('U0GRACE', {
    id: 'U0GRACE',
    name: 'grace',
    profile: { display_name: '', real_name: 'Grace Hopper', image_72: `${url}/avatars/default.png`, is_custom_image: false },
  })

  /** A person's post as Slack keeps it: in the channel, or in a thread when `thread` names its root. */
  const say = (input: { readonly user: string; readonly text: string; readonly thread?: string | undefined }) =>
    Effect.sync(() => {
      const message: FakeMessage = {
        channel: fakeChannel,
        ts: nextTs(),
        user: input.user,
        text: input.text,
        ...(input.thread === undefined ? {} : { thread_ts: input.thread }),
      }
      messages.push(message)
      return message
    })

  return {
    url,
    calls,
    messages,
    say,
    nextPost: Queue.take(posted).pipe(Effect.timeout('6 seconds')),
    /** The next answer at a `response_url`. */
    nextResponse: Queue.take(responses).pipe(Effect.timeout('6 seconds')),
    answered,
    /** The next private line `chat.postEphemeral` showed someone (M66). */
    nextEphemeral: Queue.take(ephemerals).pipe(Effect.timeout('6 seconds')),
    people,
  }
})

export type FakeSlack = Effect.Success<typeof fakeSlack>

/** The Events API body Slack sends for one message. */
export const eventBody = (message: FakeMessage, team = fakeTeam) =>
  JSON.stringify({
    token: 'deprecated-verification-token',
    team_id: team,
    api_app_id: 'A0APP',
    type: 'event_callback',
    event_id: `Ev${message.ts.replace('.', '')}`,
    event_time: Math.floor(Number(message.ts)),
    event: { type: 'message', ...message, event_ts: message.ts, channel_type: 'channel' },
  })

/** The headers Slack signs one delivery with, `secondsAgo` before now (the clock the adapter reads). */
export const signedHeaders = (body: string, options: { readonly secret?: string; readonly secondsAgo?: number } = {}) =>
  Effect.gen(function* () {
    const timestamp = String(Math.floor((yield* Clock.currentTimeMillis) / 1_000) - (options.secondsAgo ?? 0))
    const signature = yield* slackSignatureHeader({ signingSecret: options.secret ?? fakeSigningSecret, timestamp, body }).pipe(Effect.provide(macLayer))

    return { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature, 'content-type': 'application/json' }
  })

/** Slack delivering one message event to the adapter, signed as Slack signs it: what `POST /chat-bridge/events/slack` hands over. */
export const deliver = (adapter: ChatAdapter, message: FakeMessage, team = fakeTeam): Effect.Effect<ChatDeliveryAnswer, unknown> =>
  Effect.gen(function* () {
    const receive = adapter.receive
    if (receive === undefined) return yield* Effect.die('the adapter takes no deliveries')
    const body = eventBody(message, team)
    return yield* receive({ headers: yield* signedHeaders(body), body })
  })

/** The headers Slack signs a form delivery with (an interaction or a slash command), as {@link signedHeaders}. */
export const signedFormHeaders = (body: string, options: { readonly secret?: string; readonly secondsAgo?: number } = {}) =>
  Effect.map(signedHeaders(body, options), headers => ({ ...headers, 'content-type': 'application/x-www-form-urlencoded' }))

/**
 * The interactivity body Slack sends when `user` presses the button whose value is `button` under `message` (M59): a
 * form with one `payload` field. The `response_url` points back at the fake.
 */
export const pressBody = (input: {
  readonly fake: { readonly url: string }
  readonly user: string
  readonly message: FakeMessage
  readonly button: string
  readonly team?: string
  readonly responseUrl?: string
}) =>
  new URLSearchParams({
    payload: JSON.stringify({
      type: 'block_actions',
      team: { id: input.team ?? fakeTeam },
      user: { id: input.user, name: input.user.toLowerCase(), team_id: input.team ?? fakeTeam },
      api_app_id: 'A0APP',
      trigger_id: `trigger-${input.message.ts}-${input.user}`,
      container: { type: 'message', message_ts: input.message.ts, channel_id: input.message.channel, is_ephemeral: false, thread_ts: input.message.thread_ts },
      channel: { id: input.message.channel, name: 'notrecode' },
      message: { type: 'message', ts: input.message.ts, thread_ts: input.message.thread_ts, text: input.message.text },
      response_url: input.responseUrl ?? `${input.fake.url}/respond/${input.message.ts}`,
      actions: [{ type: 'button', action_id: 'notre-0', block_id: 'b', value: input.button, action_ts: '1700000999.000001' }],
    }),
  }).toString()

/** The form Slack posts for `/notre <text>` typed by `user` in the fake's channel (M59). */
export const commandBody = (input: {
  readonly fake: { readonly url: string }
  readonly user: string
  readonly text: string
  readonly channel?: string
  readonly team?: string
}) =>
  new URLSearchParams({
    token: 'deprecated-verification-token',
    team_id: input.team ?? fakeTeam,
    team_domain: 'notre',
    channel_id: input.channel ?? fakeChannel,
    channel_name: 'notrecode',
    user_id: input.user,
    user_name: input.user.toLowerCase(),
    command: '/notre',
    text: input.text,
    api_app_id: 'A0APP',
    response_url: `${input.fake.url}/respond/command-${input.user}`,
    trigger_id: `trigger-command-${input.user}-${input.text.length}`,
  }).toString()

/** Slack delivering one signed form to the adapter: what the Request URL hands over for a press or a command. */
export const deliverForm = (adapter: ChatAdapter, body: string): Effect.Effect<ChatDeliveryAnswer, unknown> =>
  Effect.gen(function* () {
    const receive = adapter.receive
    if (receive === undefined) return yield* Effect.die('the adapter takes no deliveries')
    return yield* receive({ headers: yield* signedFormHeaders(body), body })
  })
