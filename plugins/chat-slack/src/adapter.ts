import {
  type ChatAdapter,
  ChatAdapterFailed,
  type ChatChannelCommand,
  type ChatConnection,
  type ChatDeliveryAnswer,
  type ChatHandlers,
  type ChatInbound,
  type ChatPressAnswer,
} from '@notrecode/chat-bridge/contracts'
import { RelayClient, RelayDropped, type RelayOutgoing, type RoutedIdentity } from '@notrecode/chat-discord/relay'
import type { RelayPeer } from '@notrecode/chat-discord/relay-peer'
import type { HubOptions } from '@notrecode/chat-discord/relay-serve'
import type { WatchedPlace } from '@notrecode/chat-discord/relay-wire'
import { makeRoutedHub, type RoutedHub } from '@notrecode/chat-discord/routed-hub'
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
  /**
   * `chat-bridge.routing: routed` on the server Slack's Request URL reaches (M66, D158 PROPOSED): it routes each signed
   * event to the server that owns its conversation and serves the others the relay at `/chat-bridge/relay`.
   */
  readonly hub?: HubOptions | undefined
  /**
   * The hub this installation shares with its Discord bridge (M70, D166 PROPOSED): the server holding the Gateway is
   * also the one Slack's Request URL reaches, and one router and one loop route both. Unset with `hub`, Slack gets a
   * hub of its own, as before.
   */
  readonly routedHub?: RoutedHub | undefined
  /** `transport: relay` with `routing: routed`: this server has no Request URL and pulls its events from the hub's relay. */
  readonly relay?: SlackRelay | undefined
  /** The pull loop this installation shares with its Discord bridge when one hub routes both (M70); unset, Slack runs its own. */
  readonly relayPeer?: RelayPeer | undefined
}

export interface SlackRelay {
  /** The hub's relay route, `https://<hub>/chat-bridge/relay` (plain http only to this machine). */
  readonly url: string
  /** `secret:CHAT_BRIDGE_RELAY_TOKEN`, the same value as on the hub. */
  readonly token: Redacted.Redacted<string>
  readonly routed: RoutedIdentity
  /** How long an empty pull waits before the next; two seconds by default. */
  readonly pullIntervalMs?: number | undefined
}

export type { HubOptions, HubSql } from '@notrecode/chat-discord/relay-serve'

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

/** Slack's `response_url` takes answers for thirty minutes; an answer later than that has nowhere to go. */
const responseLifetimeMs = 30 * 60_000

/** A peer pulls every two seconds, as a Discord hub's peers do (M60), and tries the hub's socket (refused, 426) again after five minutes. */
const relayDefaults = { pullIntervalMs: 2_000, socketRetryMs: 5 * 60_000 }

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

/** The answer to a press or command from a workspace other than the bridged one, or naming none. */
const elsewhere = 'This Slack workspace is not the one this NOTREcode server bridges; nothing changed.'
/** The answer while this server cannot confirm its own workspace (its bot token was refused or Slack is unreachable). */
const unconfirmed =
  'This NOTREcode server cannot confirm which Slack workspace it bridges right now, so nothing changed; `notre chat-bridge status` on its server says why.'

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
  const known = yield* Ref.make<Option.Option<{ readonly team: string; readonly teamName: string; readonly bot: string; readonly botId: string }>>(
    Option.none(),
  )
  const whoami = Effect.flatMap(Ref.get(known), cached =>
    Option.match(cached, {
      onSome: Effect.succeed,
      onNone: () =>
        api.authTest.pipe(
          Effect.map(auth => ({ team: auth.team_id, teamName: auth.team ?? auth.team_id, bot: auth.user ?? auth.user_id, botId: auth.user_id })),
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
  /**
   * The workspace a delivery, press or command must name to count (PR #82 review: the check failed open): the configured
   * one, else the bot token's own. `None` while neither is known, as when `auth.test` fails; the callers then refuse,
   * so a request that names no workspace, or any workspace while this one is unknown, never reaches the bridge.
   */
  const ours: Effect.Effect<Option.Option<string>> = options.teamId === undefined ? Effect.option(team) : Effect.succeed(Option.some(options.teamId))
  /**
   * Whose a request is: this server's workspace, another (or none named), or `unknown` while this server cannot say which
   * workspace it bridges. Only `ours` is let through.
   */
  const workspaceOf = (claimed: string | undefined) =>
    Effect.map(ours, (known): 'ours' | 'elsewhere' | 'unknown' => {
      if (claimed === undefined || claimed === '') return 'elsewhere'
      if (Option.isNone(known)) return 'unknown'
      return claimed === known.value ? 'ours' : 'elsewhere'
    })
  /** The line a refused press or command is answered with. */
  const refusal = (verdict: 'elsewhere' | 'unknown') => (verdict === 'unknown' ? unconfirmed : elsewhere)
  /** The bot as Slack shows it, for a line that says how to mention it. */
  const botName = whoami.pipe(
    Effect.map(identity => identity.bot),
    Effect.orElseSucceed(() => 'notre'),
  )

  /** Threads opened here since start: a routed server lists them as its own conversations at once. */
  const opened = yield* Ref.make<ReadonlyArray<string>>([])
  /** What a peer's relay listener sends besides acks: a fresh watch list after a thread opened here. */
  const outgoing = options.relayPeer?.outgoing ?? (yield* Queue.sliding<RelayOutgoing>(64))
  const say = (place: string, line: string) => {
    const where = SlackEvents.splitPlace(place)
    return api
      .postMessage({ channel: where.channel, text: line, threadTs: where.ts })
      .pipe(Effect.catch(error => Effect.logWarning(`the chat-bridge router could not post in ${place}: ${error.message}`)))
  }
  /** The router for several servers, when Slack's Request URL reaches this one; a router it cannot open leaves it alone. */
  const hub: RoutedHub | undefined =
    options.routedHub ??
    (options.hub === undefined
      ? undefined
      : yield* makeRoutedHub({ options: options.hub, platforms: ['slack'] }).pipe(
          Effect.catchTag('HubStoreFailed', error =>
            Effect.as(Effect.logWarning(`the chat-bridge router did not start, so this server listens alone: ${error.message}; ${error.hint}`), undefined),
          ),
        ))
  // A moved conversation's earlier history: Slack's link to the channel, as the hub knows no message link.
  if (hub !== undefined)
    yield* hub.register('slack', { say, movedUrl: message => `https://slack.com/app_redirect?channel=${message.place.split('/')[0] ?? ''}` })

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

  /** The bot's mention, when a message starts with it and names a thread command: `@notre model x` in a mirrored thread. */
  const threadCommandOf = (inbound: { readonly place: string; readonly text: string }) =>
    Effect.map(Effect.option(whoami), identity =>
      Option.isNone(identity) || SlackEvents.splitPlace(inbound.place).ts === undefined
        ? undefined
        : SlackInteractions.threadCommand(inbound.text, { id: identity.value.botId, name: identity.value.bot }),
    )

  /**
   * The bridge's handlers as this adapter feeds them, here or from a hub: a thread command (M66) is answered privately
   * in its thread, under the bridge's own rights, instead of being mirrored; a press relayed without a name gets one.
   */
  const bridged = (handlers: ChatHandlers): ChatHandlers => ({
    ...handlers,
    message: inbound =>
      Effect.gen(function* () {
        const said = yield* threadCommandOf(inbound)
        if (said === undefined) return yield* handlers.message(inbound)
        const bot = yield* botName
        const answer =
          said.value === ''
            ? { _tag: 'Reply' as const, text: SlackInteractions.threadUsage(said.name, bot) }
            : yield* handlers.command({
                id: inbound.id,
                kind: 'run',
                name: said.name,
                value: said.value,
                place: inbound.place,
                authorId: inbound.authorId,
                ...(inbound.moved === undefined ? {} : { moved: true }),
              })
        if (answer._tag !== 'Reply') return
        const where = SlackEvents.splitPlace(inbound.place)
        yield* api
          .postEphemeral({ channel: where.channel, user: inbound.authorId, threadTs: where.ts, text: SlackEvents.slackText(answer.text) })
          .pipe(Effect.catch(error => Effect.logWarning(`a Slack thread command was not answered: ${error.message}`)))
      }),
    press: press =>
      press.authorName !== undefined
        ? handlers.press(press)
        : Effect.flatMap(personOf(press.authorId), person => handlers.press({ ...press, authorName: person.name })),
  })

  const deliver = (handlers: ChatHandlers, delivery: { readonly team: string; readonly event: SlackMessageEvent }) =>
    Effect.gen(function* () {
      const whose = yield* workspaceOf(delivery.team)
      if (whose !== 'ours') return yield* Effect.logWarning(`a Slack message from workspace ${delivery.team || '(none)'} was dropped: ${refusal(whose)}`)
      if (!SlackEvents.isPersonPost(delivery.event)) return
      const inbound = yield* inboundOf({ team: delivery.team, channel: delivery.event.channel, message: delivery.event })
      yield* hub === undefined ? handlers.message(inbound) : hub.message('slack', inbound, handlers.message)
    }).pipe(Effect.catchCause(cause => Effect.logWarning('a Slack message could not be handed to the bridge', cause)))

  /**
   * One press or command, handed to the bridge and answered in Slack. A press from another workspace, or a command when
   * the bridge takes none, is answered without the bridge. A command answered within `commandWait` goes back in the
   * HTTP answer `receive` is holding; a later one follows at its `response_url`.
   */
  const interact = (handlers: ChatHandlers, item: Interaction) =>
    Effect.gen(function* () {
      const answered =
        (what: string) =>
        <E>(effect: Effect.Effect<void, E, HttpClient.HttpClient>) =>
          effect.pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.catchCause(cause => Effect.logWarning(`a Slack ${what} was not answered: ${Cause.pretty(cause)}`)),
          )
      if (item._tag === 'Press') {
        const press = item.press
        const respond = (answer: ChatPressAnswer) => respondToSlack(press.responseUrl, pressAnswer(answer)).pipe(answered('button press'))
        const whose = yield* workspaceOf(press.team)
        if (whose !== 'ours') return yield* respond({ _tag: 'Reply', text: refusal(whose) })
        const place = `${press.channel}/${press.root}`
        const local = (moved: boolean) =>
          Effect.flatMap(handlers.press({ id: press.id, button: press.button, place, authorId: press.user, ...(moved ? { moved: true } : {}) }), respond)
        if (hub === undefined) return yield* local(false)
        return yield* hub.interaction({
          platform: 'slack',
          event: { _tag: 'Component', seq: 0, component: { id: press.id, customId: press.button, place, authorId: press.user } },
          reply: (text, update) => respond({ _tag: update ? 'Update' : 'Reply', text }),
          local,
          lifetimeMs: responseLifetimeMs,
        })
      }
      const command = item.command
      /** The line Slack is waiting on: in the HTTP answer while `receive` still holds it, at its `response_url` after. */
      const settle = (text: string) =>
        Effect.gen(function* () {
          const onTime = yield* Ref.modify(item.state, state => (state === 'waiting' ? [true, 'answered' as const] : [false, state]))
          if (onTime) return yield* Deferred.succeed(item.answer, text)
          yield* respondToSlack(command.responseUrl, { response_type: 'ephemeral', text: SlackEvents.slackText(text) })
        }).pipe(answered('command'))
      const whose = yield* workspaceOf(command.team)
      if (whose !== 'ours') return yield* settle(refusal(whose))
      if (command.name === undefined) return yield* settle(SlackInteractions.help(command.command))
      const channelCommand = handlers.channelCommand
      if (channelCommand === undefined) return yield* settle('This NOTREcode server takes no channel commands.')
      const asked: ChatChannelCommand = {
        id: command.id,
        name: command.name,
        value: command.value,
        channel: command.channel,
        guild: command.team,
        authorId: command.user,
        authorName: (yield* personOf(command.user)).name,
      }
      const local = () => Effect.flatMap(channelCommand(asked), settle)
      // Routed as a new post in that channel would be, so the server that would take the conversation answers it.
      if (hub === undefined) return yield* local()
      yield* hub.interaction({ platform: 'slack', event: { _tag: 'Channel', seq: 0, channel: asked }, reply: settle, local, lifetimeMs: responseLifetimeMs })
    }).pipe(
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
      if (interaction._tag === 'Command' && interaction.name === undefined) {
        const bot = yield* botName
        const word = SlackInteractions.threadWord(interaction)
        const line = word === undefined ? SlackInteractions.help(interaction.command, bot) : SlackInteractions.threadHint(interaction.command, word, bot)
        return ephemeral(SlackEvents.slackText(line))
      }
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

  /**
   * The places a routed server hears, for its `Watch` or a hub's own list: the configured channel takes new posts for
   * whichever server is available (`channel`); the bridge's mirrors and the threads opened here are its own (`mirror`).
   */
  const watchedPlaces = (handlers: ChatHandlers) =>
    Effect.gen(function* () {
      const guild = yield* team.pipe(Effect.orElseSucceed(() => options.teamId ?? ''))
      const places = new Map<string, WatchedPlace>([[options.channelId, { place: options.channelId, guild, kind: 'channel' }]])
      for (const each of yield* handlers.places)
        if (!places.has(each.place)) places.set(each.place, { place: each.place, guild: each.guild, kind: each.kind ?? 'mirror' })
      for (const place of yield* Ref.get(opened)) if (!places.has(place)) places.set(place, { place, guild, kind: 'mirror' })

      return [...places.values()]
    })

  /**
   * A peer of a routed hub (M66): Slack's Request URL reaches the hub, so this server dials out and pulls the events the
   * hub routed to it over the relay protocol, and posts to Slack itself. Like a Discord peer it takes no lock.
   */
  const refused = (error: { readonly message: string; readonly hint: string }) =>
    Effect.andThen(
      SubscriptionRef.update(connection, current => ({ ...current, state: 'refused' as const, problem: error.message, hint: error.hint })),
      Effect.logWarning(`the Slack bridge stopped: ${error.message}; ${error.hint}`),
    )
  const peerListener = (handlers: ChatHandlers, relay: SlackRelay) =>
    Effect.gen(function* () {
      const bot = whoami.pipe(
        Effect.map(me => me.botId),
        Effect.mapError(error => new RelayDropped({ message: `${error.message}; ${error.hint}` })),
      )
      // Named Slack's, so a hub hearing both platforms keys them apart from Discord's places.
      const places = Effect.map(watchedPlaces(handlers), each => each.map(place => ({ ...place, platform: 'slack' as const })))
      const watch = Effect.gen(function* () {
        return { _tag: 'Watch' as const, bot: yield* bot, places: yield* places, server: relay.routed.id, priority: relay.routed.priority }
      })
      const connected = (_via: 'socket' | 'pull', moved: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          // Before recovery: a conversation failover moved away is let go, never read again from history here.
          if (moved.length > 0 && handlers.movedAway !== undefined) yield* handlers.movedAway(moved)
          yield* handlers.ready()
        })
      // One session for both platforms when a hub routes them together (M70): this listener joins it.
      if (options.relayPeer !== undefined)
        return yield* options.relayPeer.run({ platform: 'slack', handlers, bot, places, choices: Effect.succeed([]), connected, refused })
      yield* Queue.clear(outgoing)
      return yield* RelayClient.run({
        url: relay.url,
        token: relay.token,
        // The hub answers the socket 426, so the peer pulls over HTTP, as a Discord hub's peers do.
        socket: yield* RelayClient.socket(relay.url),
        watch,
        // Slack's commands have no autocomplete to fill.
        choices: Effect.succeed([]),
        outgoing,
        handlers,
        connected,
        pullIntervalMs: relay.pullIntervalMs ?? relayDefaults.pullIntervalMs,
        socketRetryMs: relayDefaults.socketRetryMs,
        server: relay.routed,
      })
    }).pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.catchTag('RelayRefused', refused))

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

        const place = `${channel}/${root}`
        if (hub !== undefined || options.relay !== undefined) {
          yield* Ref.update(opened, places => [...places, place])
          if (hub !== undefined) yield* hub.rewatch
          else yield* Queue.offer(outgoing, { _tag: 'Rewatch' })
        }

        return { place, channel, guild, url }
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

          // A thread command was answered when it was typed; catching up never mirrors it as a message.
          return Stream.fromIterable(people).pipe(
            Stream.mapEffect(message => inboundOf({ team: input.guild, channel: where.channel, message })),
            Stream.filterEffect(inbound => Effect.map(threadCommandOf(inbound), said => said === undefined)),
          )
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
    listen: plain => {
      const handlers = bridged(plain)
      if (options.relay !== undefined) return peerListener(handlers, options.relay).pipe(Effect.forkScoped, Effect.asVoid)
      return Effect.andThen(
        Ref.set(listening, true),
        Effect.gen(function* () {
          yield* whoami.pipe(Effect.ignore)
          // The hub lists this server's places before anything is routed, as a peer's `Watch` is; then routing starts.
          if (hub !== undefined) yield* Effect.forkChild(yield* hub.attach('slack', { handlers, places: watchedPlaces(handlers) }))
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
      )
    },
    receive,
    ...(hub === undefined ? {} : { hub: hub.serve }),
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
    relay:
      options.relay === undefined
        ? Effect.succeed(null)
        : RelayClient.status({ url: options.relay.url, token: options.relay.token }).pipe(Effect.provideService(HttpClient.HttpClient, http)),
    takeover: Effect.fail(
      new ChatAdapterFailed({
        message: 'Slack sends events to one Request URL, so there is no listener to take over',
        hint: 'Point the Slack app’s Event Subscriptions, Interactivity and slash command Request URLs at https://<this server>/chat-bridge/events/slack.',
      }),
    ),
    connection: SubscriptionRef.get(connection),
  }
})
