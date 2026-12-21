import { Duration, Effect, Fiber, Redacted, Ref, Schedule, Schema } from 'effect'
import { Socket } from 'effect/socket'
import { DiscordAuthor, DiscordMessagePayload, isHumanMessage } from '@notrecode/chat-relay/discord-message'

/** Discord's Gateway address, version 10 with JSON frames. */
export const gatewayUrl = 'wss://gateway.discord.gg/?v=10&encoding=json'

/**
 * The intents a mirror asks for, and nothing more: guilds (to see threads), guild messages, and the privileged Message
 * Content, without which every human reply in a mirrored thread would arrive empty.
 */
export const mirrorIntents = (1 << 0) | (1 << 9) | (1 << 15)

const opDispatch = 0
const opHeartbeat = 1
const opIdentify = 2
const opReconnect = 7
const opInvalidSession = 9
const opHello = 10

/** Close codes that no reconnect repairs: a bad token, and intents the application was not granted. */
const fatalCloses = new Map([
  [
    4004,
    {
      message: 'Discord refused the bot token',
      hint: 'Store the bot token again with `notre secrets set DISCORD_BOT_TOKEN`, then `notre chat-bridge status`.',
    },
  ],
  [
    4013,
    {
      message: 'Discord refused the Gateway intents',
      hint: 'Update notrecode: it asked Discord for intents Discord does not know.',
    },
  ],
  [
    4014,
    {
      message: 'Discord has not granted the Message Content intent',
      hint: 'In the Discord developer portal, open the application → Bot and switch on Message Content Intent, then `notre chat-bridge status`.',
    },
  ],
])

/** The Gateway closed for good: no reconnect will fix it, and `hint` says what will. */
export class DiscordGatewayRefused extends Schema.TaggedError<DiscordGatewayRefused>()('DiscordGatewayRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The connection dropped or Discord asked for a new one: the caller reconnects. */
// audit-justified error-hint: a reconnect signal the gateway loop retries on; it never reaches a person, DiscordGatewayRefused does
export class DiscordGatewayDropped extends Schema.TaggedError<DiscordGatewayDropped>()('DiscordGatewayDropped', {
  message: Schema.String,
}) {}

const Frame = Schema.Struct({
  op: Schema.Int,
  d: Schema.optionalKey(Schema.Unknown),
  s: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  t: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const decodeFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(Frame))
const Hello = Schema.Struct({ heartbeat_interval: Schema.Number })
const decodeHello = Schema.decodeUnknownEffect(Hello)
const Ready = Schema.Struct({
  user: Schema.Struct({ id: Schema.String, username: Schema.String }),
  application: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
})
const decodeReady = Schema.decodeUnknownEffect(Ready)

/** The fields of a `MESSAGE_CREATE` a mirror reads; everything else in the payload is ignored. */
const decodeMessageCreate = Schema.decodeUnknownEffect(DiscordMessagePayload)

/** The fields of an `INTERACTION_CREATE` a slash command or a button press reads: who, where, which command or button and the typed value. */
const InteractionCreate = Schema.Struct({
  id: Schema.String,
  token: Schema.String,
  type: Schema.Int,
  guild_id: Schema.optionalKey(Schema.String),
  channel_id: Schema.String,
  member: Schema.Struct({ user: Schema.Struct({ id: Schema.String }) }),
  data: Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    custom_id: Schema.optionalKey(Schema.String),
    options: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.optionalKey(Schema.Unknown) }))),
  }),
})
const decodeInteractionCreate = Schema.decodeUnknownEffect(InteractionCreate)
const decodeOptionValue = Schema.decodeUnknownOption(Schema.Union([Schema.String, Schema.Number]))

/** Discord's interaction types for a sent command, a pressed button and an option being typed. */
const applicationCommand = 2
const messageComponent = 3
const autocomplete = 4

/**
 * A slash command in a guild channel or thread, sent (`run`) or still being typed (`suggest`), or a button pressed under
 * a bot message (`press`, whose `name` is the button's `custom_id`).
 */
export interface DiscordInteraction {
  readonly id: string
  readonly token: string
  readonly kind: 'run' | 'suggest' | 'press'
  readonly name: string
  readonly value: string
  readonly channelId: string
  readonly userId: string
}

/** One message a person typed in a guild channel or thread: never a bot's, a webhook's or a system notice. */
export interface DiscordMessage {
  readonly id: string
  readonly guildId: string
  readonly channelId: string
  readonly authorId: string
  readonly authorName: string
  /** The author's avatar hash, when they set one (M57). */
  readonly authorAvatar?: string
  readonly content: string
}

export interface GatewayOptions {
  readonly socket: Socket.Socket
  readonly token: Redacted.Redacted<string>
  /** Whether a guild's messages and commands reach the handlers: the servers mirrors live in. */
  readonly admitsGuild: (guildId: string) => Effect.Effect<boolean>
  /** Every human message of the guild; the bridge decides which channel is a mirror. */
  readonly onMessage: (message: DiscordMessage) => Effect.Effect<void>
  /** The bot's own identity and its application, once Discord accepted the token. */
  readonly onReady?: (bot: { readonly id: string; readonly name: string; readonly applicationId: string }) => Effect.Effect<void>
  /** Slash commands in this guild, sent or being typed. */
  readonly onInteraction?: (interaction: DiscordInteraction) => Effect.Effect<void>
}

const textOf = (chunk: string | Uint8Array) => (typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))

/**
 * One Gateway session: identify, heartbeat at Discord's interval, hand each human guild message to `onMessage`. It ends
 * with `DiscordGatewayDropped` when the socket closes or Discord asks for a reconnect, and with `DiscordGatewayRefused`
 * when the close code says no reconnect can help (token, intents). The token travels only in the identify frame.
 */
const runGatewaySession = (options: GatewayOptions) =>
  Effect.scoped(
    Effect.gen(function* () {
      const reader = yield* options.socket.reader
      const writer = yield* options.socket.writer
      const sequence = yield* Ref.make<number | null>(null)
      const heartbeat = Effect.flatMap(Ref.get(sequence), s => writer.write(JSON.stringify({ op: opHeartbeat, d: s })))
      let beating: Fiber.Fiber<unknown, unknown> | undefined

      const handle = (raw: string) =>
        Effect.gen(function* () {
          const frame = yield* decodeFrame(raw).pipe(Effect.orElseSucceed(() => undefined))
          if (frame === undefined) return
          if (typeof frame.s === 'number') yield* Ref.set(sequence, frame.s)
          if (frame.op === opHello) {
            const hello = yield* decodeHello(frame.d).pipe(Effect.orElseSucceed(() => ({ heartbeat_interval: 41_250 })))
            if (beating !== undefined) yield* Fiber.interrupt(beating)
            beating = yield* heartbeat.pipe(
              Effect.repeat(Schedule.spaced(Duration.millis(hello.heartbeat_interval))),
              Effect.delay(Duration.millis(hello.heartbeat_interval)),
              Effect.ignore,
              Effect.forkScoped,
            )
            yield* writer.write(
              JSON.stringify({
                op: opIdentify,
                d: { token: Redacted.value(options.token), intents: mirrorIntents, properties: { os: 'linux', browser: 'notrecode', device: 'notrecode' } },
              }),
            )
            return
          }
          if (frame.op === opHeartbeat) return yield* heartbeat
          if (frame.op === opReconnect) return yield* new DiscordGatewayDropped({ message: 'Discord asked for a reconnect' })
          if (frame.op === opInvalidSession) return yield* new DiscordGatewayDropped({ message: 'Discord invalidated the session' })
          if (frame.op !== opDispatch) return
          if (frame.t === 'READY') {
            const ready = yield* decodeReady(frame.d).pipe(Effect.orElseSucceed(() => undefined))
            if (ready !== undefined && options.onReady !== undefined)
              yield* options.onReady({ id: ready.user.id, name: ready.user.username, applicationId: ready.application?.id ?? ready.user.id })
            return
          }
          if (frame.t === 'INTERACTION_CREATE') {
            const interaction = yield* decodeInteractionCreate(frame.d).pipe(Effect.orElseSucceed(() => undefined))
            if (interaction === undefined || interaction.guild_id === undefined || options.onInteraction === undefined) return
            if (!(yield* options.admitsGuild(interaction.guild_id))) return
            const name = interaction.type === messageComponent ? interaction.data.custom_id : interaction.data.name
            if (name === undefined) return
            if (interaction.type !== applicationCommand && interaction.type !== autocomplete && interaction.type !== messageComponent) return
            const option = interaction.data.options?.find(each => each.name === name) ?? interaction.data.options?.[0]
            const value = decodeOptionValue(option?.value)
            yield* options.onInteraction({
              id: interaction.id,
              token: interaction.token,
              kind: interaction.type === autocomplete ? 'suggest' : interaction.type === messageComponent ? 'press' : 'run',
              name,
              value: value._tag === 'Some' ? String(value.value) : '',
              channelId: interaction.channel_id,
              userId: interaction.member.user.id,
            })
            return
          }
          if (frame.t !== 'MESSAGE_CREATE') return
          const message = yield* decodeMessageCreate(frame.d).pipe(Effect.orElseSucceed(() => undefined))
          if (message === undefined || message.guild_id === undefined || !(yield* options.admitsGuild(message.guild_id))) return
          if (!isHumanMessage(message)) return
          yield* options.onMessage({
            id: message.id,
            guildId: message.guild_id,
            channelId: message.channel_id,
            ...DiscordAuthor.of(message.author),
            content: message.content,
          })
        })

      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- Gateway frames are handled in arrival order
      while (true) {
        const chunks = yield* reader.pull.pipe(
          Effect.mapError((error): DiscordGatewayRefused | DiscordGatewayDropped => {
            const reason = error.reason
            if (reason._tag !== 'SocketCloseError') return new DiscordGatewayDropped({ message: `the Gateway connection failed (${reason._tag})` })
            const fatal = fatalCloses.get(reason.code)
            return fatal === undefined ? new DiscordGatewayDropped({ message: `the Gateway closed (${reason.code})` }) : new DiscordGatewayRefused(fatal)
          }),
        )
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- Gateway frames are handled in arrival order
        for (const chunk of chunks) yield* handle(textOf(chunk))
      }
    }),
  )

/**
 * The Gateway socket on this host's WebSocket (Node 22+, browsers, workerd all have a global one); it dials per session.
 * The address is Discord's unless `chat-bridge.gatewayUrl` names another (M60): a local fake Gateway a system test or a
 * side server drives, the way `chat-bridge.discordApi` points REST at a fixture.
 */
const gatewaySocketAt = (url: string = gatewayUrl) => Socket.makeWebSocket(url).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal))

/**
 * A resident Gateway connection: each dropped session reconnects after a backoff (capped at a minute), a refused one
 * ends the loop with its repair hint. Lives as long as the caller's scope.
 */
const runGateway = (options: GatewayOptions) =>
  runGatewaySession(options).pipe(
    Effect.retry({
      while: error => error._tag === 'DiscordGatewayDropped',
      schedule: Schedule.min([Schedule.exponential(Duration.seconds(1)), Schedule.spaced(Duration.minutes(1))]),
    }),
  )

/** The bot's Gateway connection: one session, the resident loop that reconnects it, and the socket it dials. */
export class DiscordGateway {
  static readonly runSession = runGatewaySession
  static readonly run = runGateway
  static readonly socketAt = gatewaySocketAt
}
