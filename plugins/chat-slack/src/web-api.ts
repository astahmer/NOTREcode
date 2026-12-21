import { Duration, Effect, Redacted, Schema } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'

/** Slack's Web API root. */
export const slackApi = 'https://slack.com/api'

/** A Slack Web API call that failed: unreachable, rate limited past the waits, or answered `ok: false`. */
export class SlackRequestFailed extends Schema.TaggedError<SlackRequestFailed>()('SlackRequestFailed', {
  message: Schema.String,
  hint: Schema.String,
  /** Slack's own error code (`invalid_auth`, `not_in_channel`, …), or the HTTP status when there was none. */
  code: Schema.String,
}) {}

/** How many times one call waits out a 429's `Retry-After` before failing to the bridge, which retries the post itself. */
const maxRateLimitWaits = 2

/**
 * How long one Slack exchange (the request and its answer's body) may take before it fails (PR #82 review): a connection
 * Slack never answers would otherwise hold a post, a mirror's catch-up or a button's answer forever. Slack answers in well
 * under a second; ten leaves room for a slow network without ever looking like a hang.
 */
export const slackRequestTimeout = Duration.seconds(10)

/** The failure a call that ran past its time limit ends in: named, with how long it waited, so `chat-bridge status` says why. */
const timedOut = (what: string, limit: Duration.Duration) =>
  new SlackRequestFailed({
    message: `${what}: Slack did not answer within ${Duration.format(limit)}`,
    hint: hintOf('timeout'),
    code: 'timeout',
  })

/** The repair for one Slack error code: the token, the app's scopes, the channel membership, or a moment's wait. */
export const hintOf = (code: string) => {
  if (code === 'invalid_auth' || code === 'not_authed' || code === 'account_inactive' || code === 'token_revoked')
    return 'The Slack bot token was refused: store the app’s Bot User OAuth Token again with `notre secrets set SLACK_BOT_TOKEN`, then restart `notre serve`.'
  if (code === 'missing_scope')
    return 'Add the bot scopes chat:write, channels:history, groups:history, channels:read, groups:read and users:read to the Slack app, reinstall it, and store the new token.'
  if (code === 'not_in_channel' || code === 'channel_not_found') return 'Invite the bot to the channel in Slack: `/invite @<bot name>` there.'
  if (code === 'timeout')
    return 'Slack or the network between here and Slack is slow or down: the bridge tries again on its next post; `notre chat-bridge status` shows whether Slack answers.'
  return 'Retry in a moment; `notre chat-bridge status` shows whether Slack answers.'
}

const Envelope = Schema.Struct({ ok: Schema.Boolean, error: Schema.optionalKey(Schema.String) })
const decodeEnvelope = Schema.decodeUnknownEffect(Envelope)

const AuthTest = Schema.Struct({
  team_id: Schema.String,
  team: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.String),
  user_id: Schema.String,
})
const Posted = Schema.Struct({ channel: Schema.String, ts: Schema.String })
const Ephemeral = Schema.Struct({ message_ts: Schema.optionalKey(Schema.String) })
const Permalink = Schema.Struct({ permalink: Schema.String })
/** One message as `conversations.replies` and `conversations.history` return it; only what the bridge reads. */
export const SlackMessage = Schema.Struct({
  ts: Schema.String,
  thread_ts: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  subtype: Schema.optionalKey(Schema.String),
  bot_id: Schema.optionalKey(Schema.String),
})
export type SlackMessage = typeof SlackMessage.Type
const Page = Schema.Struct({
  messages: Schema.Array(SlackMessage),
  response_metadata: Schema.optionalKey(Schema.Struct({ next_cursor: Schema.optionalKey(Schema.String) })),
})
const UserInfo = Schema.Struct({
  user: Schema.Struct({
    id: Schema.String,
    name: Schema.optionalKey(Schema.String),
    real_name: Schema.optionalKey(Schema.String),
    profile: Schema.optionalKey(
      Schema.Struct({
        display_name: Schema.optionalKey(Schema.String),
        real_name: Schema.optionalKey(Schema.String),
        image_72: Schema.optionalKey(Schema.String),
        is_custom_image: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
})
const Conversations = Schema.Struct({
  channels: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String), is_member: Schema.optionalKey(Schema.Boolean) })),
  response_metadata: Schema.optionalKey(Schema.Struct({ next_cursor: Schema.optionalKey(Schema.String) })),
})

/** A Slack person as the bridge names them: their display name, else their full name, else their handle; and their picture. */
export interface SlackPerson {
  readonly id: string
  readonly name: string
  /** The 72-pixel picture's address when they uploaded their own; Slack's generated default is left out. */
  readonly image: string | undefined
}

export interface SlackWebApiOptions {
  /** The bot token (`xoxb-…`), resolved server-side from `secret:SLACK_BOT_TOKEN`; it only ever leaves in the Authorization header. */
  readonly token: Redacted.Redacted<string>
  /** Defaults to {@link slackApi}. */
  readonly baseUrl?: string | undefined
  /** How long one exchange may take; defaults to {@link slackRequestTimeout}. A test shortens it. */
  readonly timeout?: Duration.Input | undefined
}

/**
 * The Slack Web API calls a mirror needs, as the bot: who it is, post into a thread, read a thread's replies, name a
 * person, list the channels it is in. Reads go as GET with query parameters and writes as JSON, as Slack documents each
 * method; a 429 waits Slack's `Retry-After` and tries again, bounded.
 */
export const makeSlackWebApi = Effect.fn('slack web api make')(function* (options: SlackWebApiOptions) {
  const limit = Duration.fromInputUnsafe(options.timeout ?? slackRequestTimeout)
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(options.baseUrl ?? slackApi)),
    HttpClient.mapRequest(HttpClientRequest.setHeader('authorization', `Bearer ${Redacted.value(options.token)}`)),
  )

  const call = <A>(request: HttpClientRequest.HttpClientRequest, what: string, shape: Schema.Codec<A, unknown>) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one retry after each 429 wait, in order
      for (let attempt = 0; ; attempt++) {
        // The time limit covers the answer's body too: a server that sends headers and then stalls is as hung as a silent one.
        const { response, body } = yield* client.execute(request).pipe(
          Effect.flatMap(response => Effect.map(response.json.pipe(Effect.orElseSucceed((): unknown => ({}))), body => ({ response, body }))),
          Effect.mapError(
            error =>
              new SlackRequestFailed({ message: `${what}: Slack could not be reached (${error._tag})`, hint: hintOf('unreachable'), code: 'unreachable' }),
          ),
          Effect.timeoutOrElse({ duration: limit, orElse: () => Effect.fail(timedOut(what, limit)) }),
        )
        if (response.status === 429 && attempt < maxRateLimitWaits) {
          const after = Number(response.headers['retry-after'] ?? '1')
          yield* Effect.sleep(Duration.seconds(Number.isFinite(after) && after > 0 ? Math.min(after, 30) : 1))
          continue
        }
        const envelope = yield* decodeEnvelope(body).pipe(Effect.orElseSucceed(() => ({ ok: false, error: `http_${response.status}` })))
        if (!envelope.ok) {
          const code = envelope.error ?? `http_${response.status}`
          return yield* new SlackRequestFailed({ message: `${what}: Slack answered ${code}`, hint: hintOf(code), code })
        }
        return yield* Schema.decodeUnknownEffect(shape)(body).pipe(
          Effect.mapError(() => new SlackRequestFailed({ message: `${what}: Slack answered in an unexpected shape`, hint: hintOf('shape'), code: 'shape' })),
        )
      }
    })

  const get = <A>(method: string, params: Record<string, string>, what: string, shape: Schema.Codec<A, unknown>) =>
    call(HttpClientRequest.get(`/${method}`).pipe(HttpClientRequest.setUrlParams(params)), what, shape)

  /** One page after another until Slack's cursor runs out, capped so a runaway cursor cannot loop forever. */
  const pages = <A>(
    read: (cursor: string | undefined) => Effect.Effect<{ readonly items: ReadonlyArray<A>; readonly next: string | undefined }, SlackRequestFailed>,
  ) =>
    Effect.gen(function* () {
      const all: Array<A> = []
      let cursor: string | undefined
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each page's cursor comes from the one before
      for (let page = 0; page < 50; page++) {
        const read1 = yield* read(cursor)
        all.push(...read1.items)
        if (read1.next === undefined || read1.next === '') break
        cursor = read1.next
      }

      return all
    })

  return {
    /** The bot's own identity and workspace: `auth.test`. */
    authTest: get('auth.test', {}, 'check the Slack bot token', AuthTest),
    /**
     * One message, in a thread when `threadTs` is set; links and media never unfurl, so a mirrored line stays one line.
     * `blocks` (M59) lays it out with buttons; `text` stays its fallback.
     */
    postMessage: (input: {
      readonly channel: string
      readonly text: string
      readonly threadTs?: string | undefined
      readonly blocks?: ReadonlyArray<unknown> | undefined
    }) =>
      call(
        HttpClientRequest.post('/chat.postMessage').pipe(
          HttpClientRequest.bodyJsonUnsafe({
            channel: input.channel,
            text: input.text,
            ...(input.threadTs === undefined ? {} : { thread_ts: input.threadTs }),
            ...(input.blocks === undefined ? {} : { blocks: input.blocks }),
            unfurl_links: false,
            unfurl_media: false,
          }),
        ),
        'post to Slack',
        Posted,
      ),
    /** A line only `user` sees, in a thread when `threadTs` is set: a thread command's answer (M66), never mirrored. */
    postEphemeral: (input: { readonly channel: string; readonly user: string; readonly text: string; readonly threadTs?: string | undefined }) =>
      call(
        HttpClientRequest.post('/chat.postEphemeral').pipe(
          HttpClientRequest.bodyJsonUnsafe({
            channel: input.channel,
            user: input.user,
            text: input.text,
            ...(input.threadTs === undefined ? {} : { thread_ts: input.threadTs }),
          }),
        ),
        'answer privately in Slack',
        Ephemeral,
      ),
    /** The address a person opens a message at. */
    permalink: (input: { readonly channel: string; readonly ts: string }) =>
      Effect.map(get('chat.getPermalink', { channel: input.channel, message_ts: input.ts }, 'read a Slack message link', Permalink), each => each.permalink),
    /** A thread's messages after `oldest` (exclusive), its root included when it is newer, oldest first. */
    replies: (input: { readonly channel: string; readonly ts: string; readonly oldest: string | undefined }) =>
      pages(cursor =>
        Effect.map(
          get(
            'conversations.replies',
            {
              channel: input.channel,
              ts: input.ts,
              limit: '200',
              ...(input.oldest === undefined ? {} : { oldest: input.oldest }),
              ...(cursor === undefined ? {} : { cursor }),
            },
            'read a Slack thread',
            Page,
          ),
          page => ({ items: page.messages, next: page.response_metadata?.next_cursor }),
        ),
      ),
    /** A channel's top-level messages after `oldest` (exclusive), oldest first. */
    history: (input: { readonly channel: string; readonly oldest: string | undefined }) =>
      Effect.map(
        pages(cursor =>
          Effect.map(
            get(
              'conversations.history',
              {
                channel: input.channel,
                limit: '200',
                ...(input.oldest === undefined ? {} : { oldest: input.oldest }),
                ...(cursor === undefined ? {} : { cursor }),
              },
              'read a Slack channel',
              Page,
            ),
            page => ({ items: page.messages, next: page.response_metadata?.next_cursor }),
          ),
        ),
        // Slack answers a channel newest first.
        messages => messages.toSorted((left, right) => Number(left.ts) - Number(right.ts)),
      ),
    /** One person as the bridge names them. */
    person: (user: string) =>
      Effect.map(get('users.info', { user }, 'read a Slack person', UserInfo), (info): SlackPerson => {
        const profile = info.user.profile
        const name = [profile?.display_name, profile?.real_name, info.user.real_name, info.user.name].find(each => each !== undefined && each.trim() !== '')
        return {
          id: info.user.id,
          name: name?.trim() ?? info.user.id,
          image: profile?.is_custom_image === false ? undefined : profile?.image_72,
        }
      }),
    /** The channels the bot is a member of, public and private, archived ones left out. */
    channels: Effect.map(
      pages(cursor =>
        Effect.map(
          get(
            'users.conversations',
            { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '200', ...(cursor === undefined ? {} : { cursor }) },
            'list the bot’s Slack channels',
            Conversations,
          ),
          page => ({ items: page.channels, next: page.response_metadata?.next_cursor }),
        ),
      ),
      channels => channels.filter(channel => channel.is_member !== false),
    ),
  }
})

/**
 * Answer an interaction at the `response_url` Slack handed with it (M59): an ephemeral line to whoever pressed or typed,
 * or the pressed message rewritten for everyone. The URL is its own credential, so the bot token never goes with it.
 */
export const respondToSlack = Effect.fn('slack respond')(function* (
  responseUrl: string,
  body: Readonly<Record<string, unknown>>,
  timeout: Duration.Input = slackRequestTimeout,
) {
  const http = yield* HttpClient.HttpClient
  const limit = Duration.fromInputUnsafe(timeout)
  const response = yield* http.execute(HttpClientRequest.post(responseUrl).pipe(HttpClientRequest.bodyJsonUnsafe(body))).pipe(
    Effect.mapError(
      error =>
        new SlackRequestFailed({ message: `answer in Slack: Slack could not be reached (${error._tag})`, hint: hintOf('unreachable'), code: 'unreachable' }),
    ),
    Effect.timeoutOrElse({ duration: limit, orElse: () => Effect.fail(timedOut('answer in Slack', limit)) }),
  )
  if (response.status >= 300)
    return yield* new SlackRequestFailed({
      message: `answer in Slack: Slack answered ${response.status}`,
      hint: 'An answer must come within 30 minutes of the press; press again.',
      code: `http_${response.status}`,
    })
})

export type SlackWebApi = Effect.Success<ReturnType<typeof makeSlackWebApi>>
