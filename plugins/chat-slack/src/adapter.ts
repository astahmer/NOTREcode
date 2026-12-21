import {
  type ChatAdapter,
  ChatAdapterFailed,
  type ChatConnection,
  type ChatDeliveryAnswer,
  type ChatHandlers,
  type ChatInbound,
  type ChatPressAnswer,
} from '@notrecode/chat-bridge/contracts'
import { Cause, Clock, Deferred, Duration, Effect, Option, Queue, Redacted, Ref, Stream, SubscriptionRef } from 'effect'
import { HttpClient } from 'effect/http'
import { SlackEvents, type SlackMessageEvent } from './events.ts'
import { type SlackCommand, SlackInteractions, type SlackPress } from './interactions.ts'
import { macLayer, type SlackSignatureVerdict, verifySlackSignature } from './signature.ts'
import { makeSlackWebApi, respondToSlack, type SlackPerson, type SlackRequestFailed, slackApi } from './web-api.ts'

export interface SlackAdapterOptions {
  /** The bot token (`xoxb-…`), resolved server-side from `secret:SLACK_BOT_TOKEN`. */
  readonly token: Redacted.Redacted<string>
  /** The app's signing secret, resolved server-side from `secret:SLACK_SIGNING_SECRET`: what proves a delivery is Slack's. */
  readonly signingSecret: Redacted.Redacted<string>
  /** The channel each mirror opens its thread in. */
  readonly channelId: string
  /** The one workspace whose events count; defaults to the bot token's own. */
  readonly teamId?: string | undefined
  /** Defaults to Slack's Web API root; a test hands in its fake. Pictures are read from Slack's image hosts or this origin. */
  readonly baseUrl?: string | undefined
}

/** How long a person's name and picture are kept before `users.info` is asked again: a rename shows within minutes. */
const personTtlMs = 10 * 60_000

/** Deliveries waiting for the listener; past this the oldest go, as history catch-up reads them again on `ready`. */
const pendingCapacity = 1_024

/** The largest picture read: a 72-pixel image is a few KiB, so anything past this is not one. */
const maxAvatarBytes = 262_144

/**
 * How long a slash command's answer is waited for before Slack's three-second limit: within it the line goes back in
 * the HTTP answer; past it the command is acknowledged and the line follows at its `response_url`.
 */
const commandWait = Duration.millis(2_500)

/** A press or command waiting for the listener, with where a command's on-time answer goes. */
type Interaction =
  | { readonly _tag: 'Press'; readonly press: SlackPress }
  | {
      readonly _tag: 'Command'
      readonly command: SlackCommand
      readonly answer: Deferred.Deferred<string>
      readonly state: Ref.Ref<'waiting' | 'answered' | 'late'>
    }

const ephemeral = (text: string): ChatDeliveryAnswer => ({
  status: 200,
  body: JSON.stringify({ response_type: 'ephemeral', text }),
  contentType: 'application/json',
})

/** A press's answer as `response_url` takes it: a private line, or the message rewritten for everyone without its buttons. */
const pressAnswer = (answer: ChatPressAnswer) =>
  answer._tag === 'Update'
    ? { replace_original: true, text: SlackEvents.slackText(answer.text) }
    : { response_type: 'ephemeral', replace_original: false, text: SlackEvents.slackText(answer.text) }

const elsewhere = 'This Slack workspace is not the one this NOTREcode server bridges; nothing changed.'

const refusedBecause = {
  unsigned: 'the request carries no Slack signature',
  stale: 'the request was signed more than five minutes ago',
  mismatch: 'the Slack signature does not match this app’s signing secret',
} satisfies Record<Exclude<SlackSignatureVerdict, 'verified'>, string>

const failed = (error: SlackRequestFailed) => new ChatAdapterFailed({ message: error.message, hint: error.hint })

/** One picture address Slack serves: its own image hosts over https, or the configured API's origin (a local fixture). */
const pictureAddress = (key: string, apiOrigin: string) => {
  const url = URL.parse(key)
  if (url === null) return undefined
  if (url.origin === apiOrigin) return url
  if (url.protocol !== 'https:') return undefined
  const host = url.hostname
  return host === 'slack-edge.com' || host.endsWith('.slack-edge.com') || host.endsWith('.slack.com') ? url : undefined
}

/**
 * Slack as a chat-bridge platform (multiplayer M57, D140 PROPOSED): a mirror is a thread under a root post in the
 * configured channel, a post is one `chat.postMessage` into it, and people's messages arrive as Events API deliveries
 * on `POST /chat-bridge/events/slack`, verified with the app's signing secret and answered at once, then handed to the
 * listener in order. Names and pictures come from `users.info`. Since M59 (D144 PROPOSED) an approval carries Approve
 * and Deny buttons and `/notre bridge|status|profile` works in a channel: both arrive signed on the same Request URL,
 * are acknowledged at once and answered at the `response_url` Slack hands with them.
 */
export const slackAdapter = Effect.fn('slack adapter make')(function* (
  options: SlackAdapterOptions,
): Effect.fn.Return<ChatAdapter, never, HttpClient.HttpClient> {
  const http = yield* HttpClient.HttpClient
  const api = yield* makeSlackWebApi({ token: options.token, baseUrl: options.baseUrl })
  const apiOrigin = new URL(options.baseUrl ?? slackApi).origin
  const connection = yield* SubscriptionRef.make<ChatConnection>({
    platform: 'slack',
    state: 'connecting',
    bot: null,
    guild: options.teamId ?? null,
    channel: options.channelId,
    problem: null,
    hint: null,
  })
  const pending = yield* Queue.sliding<{ readonly team: string; readonly event: SlackMessageEvent }>(pendingCapacity)
  const interactions = yield* Queue.sliding<Interaction>(pendingCapacity)
  // Whether a listener takes presses and commands: without one, Slack is told at once instead of waiting on nobody.
  const listening = yield* Ref.make(false)
  const people = new Map<string, { readonly person: SlackPerson; readonly at: number }>()

  // Who the bot is and which workspace it lives in, kept once Slack said; a refused token is reported with its repair.
  const known = yield* Ref.make<Option.Option<{ readonly team: string; readonly teamName: string; readonly bot: string }>>(Option.none())
  const whoami = Effect.flatMap(Ref.get(known), cached =>
    Option.match(cached, {
      onSome: Effect.succeed,
      onNone: () =>
        api.authTest.pipe(
          Effect.map(auth => ({ team: auth.team_id, teamName: auth.team ?? auth.team_id, bot: auth.user ?? auth.user_id })),
          Effect.tap(identity => Ref.set(known, Option.some(identity))),
          Effect.tap(identity =>
            SubscriptionRef.update(connection, current => ({
              ...current,
              state: 'ready' as const,
              bot: identity.bot,
              guild: options.teamId ?? identity.team,
              problem: null,
              hint: null,
            })),
          ),
          Effect.tapError(error =>
            SubscriptionRef.update(connection, current => ({ ...current, state: 'refused' as const, problem: error.message, hint: error.hint })),
          ),
          Effect.mapError(failed),
        ),
    }),
  )
  const team = Effect.map(whoami, identity => options.teamId ?? identity.team)

  /** A person's name and picture, from the cache while fresh; a failed read names them by id and tries again next time. */
  const personOf = (user: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const cached = people.get(user)
      if (cached !== undefined && now - cached.at < personTtlMs) return cached.person
      return yield* api.person(user).pipe(
        Effect.tap(person => Effect.sync(() => people.set(user, { person, at: now }))),
        Effect.catch(error =>
          Effect.as(Effect.logWarning(`a Slack person could not be read: ${error.message}`), {
            id: user,
            name: cached?.person.name ?? user,
            image: cached?.person.image,
          }),
        ),
      )
    })

  const inboundOf = (input: { readonly team: string; readonly channel: string; readonly message: Omit<SlackMessageEvent, 'type' | 'channel'> }) =>
    Effect.gen(function* () {
      const user = input.message.user ?? ''
      const person = yield* personOf(user)
      const inbound: ChatInbound = {
        id: SlackEvents.messageIdOf(input.channel, input.message.ts),
        place: SlackEvents.placeOf({ channel: input.channel, ts: input.message.ts, thread_ts: input.message.thread_ts }),
        guild: input.team,
        authorId: user,
        authorName: person.name,
        text: SlackEvents.plainText(input.message.text ?? ''),
        ...(person.image === undefined ? {} : { authorAvatar: person.image }),
      }

      return inbound
    })

  const deliver = (handlers: ChatHandlers, delivery: { readonly team: string; readonly event: SlackMessageEvent }) =>
    Effect.gen(function* () {
      const ours = yield* team.pipe(Effect.orElseSucceed(() => delivery.team))
      if (delivery.team !== ours || !SlackEvents.isPersonPost(delivery.event)) return
      yield* handlers.message(yield* inboundOf({ team: delivery.team, channel: delivery.event.channel, message: delivery.event }))
    }).pipe(Effect.catchCause(cause => Effect.logWarning('a Slack message could not be handed to the bridge', cause)))

  /**
   * One press or command, handed to the bridge and answered in Slack. A press from another workspace, or a command when
   * the bridge takes none, is answered without the bridge. A command answered within `commandWait` goes back in the
   * HTTP answer `receive` is holding; a later one follows at its `response_url`.
   */
  const interact = (handlers: ChatHandlers, item: Interaction) =>
    Effect.gen(function* () {
      const ours = yield* team.pipe(Effect.orElseSucceed(() => undefined))
      if (item._tag === 'Press') {
        const press = item.press
        const answer: ChatPressAnswer =
          press.team !== undefined && ours !== undefined && press.team !== ours
            ? { _tag: 'Reply', text: elsewhere }
            : yield* handlers.press({
                id: press.id,
                button: press.button,
                place: `${press.channel}/${press.root}`,
                authorId: press.user,
                authorName: (yield* personOf(press.user)).name,
              })
        return yield* respondToSlack(press.responseUrl, pressAnswer(answer))
      }
      const command = item.command
      const channelCommand = handlers.channelCommand
      const text =
        ours !== undefined && command.team !== ours
          ? elsewhere
          : command.name === undefined
            ? SlackInteractions.help(command.command)
            : channelCommand === undefined
              ? 'This NOTREcode server takes no channel commands.'
              : yield* channelCommand({
                  id: command.id,
                  name: command.name,
                  value: command.value,
                  channel: command.channel,
                  guild: command.team,
                  authorId: command.user,
                  authorName: (yield* personOf(command.user)).name,
                })
      const onTime = yield* Ref.modify(item.state, state => (state === 'waiting' ? [true, 'answered' as const] : [false, state]))
      if (onTime) return yield* Deferred.succeed(item.answer, text)
      yield* respondToSlack(command.responseUrl, { response_type: 'ephemeral', text: SlackEvents.slackText(text) })
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.catchCause(cause => Effect.logWarning(`a Slack ${item._tag === 'Press' ? 'button press' : 'command'} was not answered: ${Cause.pretty(cause)}`)),
    )

  /**
   * A verified form delivery: a press is acknowledged at once, as Slack asks within three seconds, and answered at its
   * `response_url`; a command waits up to `commandWait` for its line. A `response_url` not Slack's is refused.
   */
  const receiveForm = (body: string) =>
    Effect.gen(function* () {
      const interaction = SlackInteractions.read(body)
      if (interaction._tag === 'Other') return { status: 200, body: '', contentType: 'text/plain' } satisfies ChatDeliveryAnswer
      if (!SlackInteractions.answerable(interaction.responseUrl, apiOrigin))
        return { status: 400, body: 'the response_url is not Slack’s', contentType: 'text/plain' } satisfies ChatDeliveryAnswer
      if (interaction._tag === 'Command' && interaction.name === undefined) return ephemeral(SlackInteractions.help(interaction.command))
      if (!(yield* Ref.get(listening)))
        return interaction._tag === 'Command'
          ? ephemeral('The NOTREcode bridge is not listening right now; `notre chat-bridge status` on its server says why.')
          : ({ status: 503, body: 'the chat bridge is not listening', contentType: 'text/plain' } satisfies ChatDeliveryAnswer)
      if (interaction._tag === 'Press') {
        yield* Queue.offer(interactions, { _tag: 'Press', press: interaction })
        return { status: 200, body: '', contentType: 'text/plain' } satisfies ChatDeliveryAnswer
      }
      const answer = yield* Deferred.make<string>()
      const state = yield* Ref.make<'waiting' | 'answered' | 'late'>('waiting')
      yield* Queue.offer(interactions, { _tag: 'Command', command: interaction, answer, state })
      const said = yield* Deferred.await(answer).pipe(Effect.timeoutOption(commandWait))
      if (said._tag === 'Some') return ephemeral(SlackEvents.slackText(said.value))
      const late = yield* Ref.modify(state, current => (current === 'waiting' ? [true, 'late' as const] : [false, current]))
      if (!late) return ephemeral(SlackEvents.slackText(yield* Deferred.await(answer)))

      return ephemeral('Working on it; the answer follows here.')
    })

  const receive = (input: { readonly headers: Readonly<Record<string, string>>; readonly body: string }) =>
    Effect.gen(function* () {
      const verdict = yield* verifySlackSignature({
        signingSecret: Redacted.value(options.signingSecret),
        headers: input.headers,
        body: input.body,
        nowMs: yield* Clock.currentTimeMillis,
      }).pipe(
        Effect.provide(macLayer),
        Effect.orElseSucceed((): SlackSignatureVerdict => 'mismatch'),
      )
      if (verdict !== 'verified') return { status: 401, body: refusedBecause[verdict], contentType: 'text/plain' } satisfies ChatDeliveryAnswer
      if (SlackInteractions.isForm(input.headers, input.body)) return yield* receiveForm(input.body)
      const delivery = SlackEvents.readDelivery(input.body)
      if (delivery._tag === 'Handshake')
        return { status: 200, body: JSON.stringify({ challenge: delivery.challenge }), contentType: 'application/json' } satisfies ChatDeliveryAnswer
      // Answered at once: Slack retries a delivery not acknowledged within three seconds, and naming the author waits on
      // `users.info`. The listener hands it over in arrival order; a retried one is dropped by the bridge's own claim.
      if (delivery._tag === 'Message') yield* Queue.offer(pending, { team: delivery.team, event: delivery.event })

      return { status: 200, body: '', contentType: 'text/plain' } satisfies ChatDeliveryAnswer
    })

  return {
    platform: 'slack',
    openThread: input =>
      Effect.gen(function* () {
        const channel = input.channel ?? options.channelId
        const guild = input.guild ?? (yield* team)
        // A top-level post becomes its own thread's root; otherwise the bot posts the root, named after the thread.
        const root =
          input.fromMessage === undefined
            ? (yield* api.postMessage({ channel, text: `*${SlackEvents.slackText(input.name)}*` }).pipe(Effect.mapError(failed))).ts
            : (SlackEvents.splitPlace(input.fromMessage).ts ?? input.fromMessage)
        const url = yield* api.permalink({ channel, ts: root }).pipe(Effect.orElseSucceed(() => `https://slack.com/app_redirect?channel=${channel}`))

        return { place: `${channel}/${root}`, channel, guild, url }
      }),
    history: input =>
      Stream.unwrap(
        Effect.gen(function* () {
          const where = SlackEvents.splitPlace(input.place)
          const after = SlackEvents.splitPlace(input.after).ts ?? (/^\d+\.\d+$/u.test(input.after) ? input.after : undefined)
          const messages = yield* (
            where.ts === undefined
              ? api.history({ channel: where.channel, oldest: after })
              : api.replies({ channel: where.channel, ts: where.ts, oldest: after })
          ).pipe(Effect.mapError(failed))
          const people = messages.filter(
            message =>
              SlackEvents.isPersonPost(message) &&
              // `conversations.replies` always leads with the root, which opened the mirror and was recorded then.
              message.ts !== where.ts &&
              (after === undefined || Number(message.ts) > Number(after)),
          )

          return Stream.fromIterable(people).pipe(Stream.mapEffect(message => inboundOf({ team: input.guild, channel: where.channel, message })))
        }),
      ),
    post: input =>
      Effect.gen(function* () {
        const where = SlackEvents.splitPlace(input.place)
        const text = SlackEvents.slackText(input.text)
        // Buttons are Block Kit (M59): a press comes back signed on the Request URL, with the button's id as its value.
        const blocks = input.buttons === undefined || input.buttons.length === 0 ? undefined : SlackInteractions.blocks(text, input.buttons)
        const posted = yield* api.postMessage({ channel: where.channel, text, threadTs: where.ts, blocks }).pipe(Effect.mapError(failed))

        return { id: SlackEvents.messageIdOf(posted.channel, posted.ts) }
      }),
    // Listening from the moment `listen` returns, before the bot's identity is read: a press or command that arrives
    // meanwhile waits in `interactions` rather than being told nobody listens.
    listen: handlers =>
      Effect.andThen(
        Ref.set(listening, true),
        Effect.gen(function* () {
          yield* whoami.pipe(Effect.ignore)
          // Presses and commands are answered beside the messages, each on its own: a slow turn's message never holds
          // back the click that approves another.
          yield* Queue.take(interactions).pipe(
            Effect.flatMap(item => Effect.forkChild(interact(handlers, item))),
            Effect.forever,
            Effect.forkChild,
          )
          yield* handlers.ready()
          yield* Queue.take(pending).pipe(
            Effect.flatMap(delivery => deliver(handlers, delivery)),
            Effect.forever,
          )
        }).pipe(Effect.ensuring(Ref.set(listening, false)), Effect.forkScoped, Effect.asVoid),
      ),
    receive,
    avatar: input => {
      const url = pictureAddress(input.key, apiOrigin)
      if (url === undefined) return Effect.succeed(undefined)
      // The plain client: a picture host never sees the bot token.
      return http.get(url.href).pipe(
        Effect.flatMap(response => (response.status === 200 ? response.arrayBuffer : Effect.succeed(undefined))),
        Effect.map(buffer => (buffer === undefined || buffer.byteLength > maxAvatarBytes ? undefined : new Uint8Array(buffer))),
        Effect.timeout('10 seconds'),
        Effect.mapError(
          cause =>
            new ChatAdapterFailed({ message: `the Slack picture could not be read: ${String(cause)}`, hint: 'The bridge tries again on the next post.' }),
        ),
      )
    },
    channels: Effect.gen(function* () {
      const identity = yield* whoami
      const channels = yield* api.channels.pipe(Effect.mapError(failed))

      return channels.map(channel => ({ channel: channel.id, name: channel.name ?? channel.id, guild: identity.team, guildName: identity.teamName }))
    }),
    // One workspace per installation: there is no other server to start listening in.
    admitGuild: () => Effect.void,
    // Slack has no mentions-off flag on a post, so a person is named without the markup that would ping them.
    mention: user => `@${user}`,
    // A bot token cannot read who installed the app, so `owner` names nobody on Slack: list member ids instead.
    owners: Effect.succeed([]),
    relay: Effect.succeed(null),
    takeover: Effect.fail(
      new ChatAdapterFailed({
        message: 'Slack sends events to one Request URL, so there is no listener to take over',
        hint: 'Point the Slack app’s Event Subscriptions, Interactivity and slash command Request URLs at https://<this server>/chat-bridge/events/slack.',
      }),
    ),
    connection: SubscriptionRef.get(connection),
  }
})
