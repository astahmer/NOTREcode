import { Duration, Effect, Match, Option, Redacted, Schema, Stream } from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { DiscordAuthor, DiscordMessagePayload, isHumanMessage } from '@notrecode/chat-relay/discord-message'

/** Discord's REST root; a test points the client at its own loopback fixture instead. */
export const discordApi = 'https://discord.com/api/v10'

/** Discord's limit on ordinary message text: a longer one is cut with an ellipsis, never refused. */
export const maxContent = 2_000

/** Discord's limit on a thread name. */
const maxThreadName = 100

/** A public thread with no starter message: the channel-type Discord calls `PUBLIC_THREAD`. */
const publicThread = 11

/** A week, the longest auto-archive Discord allows without boosts: a quiet mirror stays open between sessions. */
const autoArchiveMinutes = 10_080

/** Interaction callback types: a message, an update of the message a pressed button sits on, and autocomplete choices. */
const channelMessage = 4
const updateMessage = 7
const autocompleteResult = 8
/** A private "thinking" placeholder for a slash command, and a silent acknowledgement of a button press (M60). */
const deferredChannelMessage = 5
const deferredUpdateMessage = 6

/** An interaction answer only its author sees. */
const ephemeral = 64

/** Discord shows at most 25 autocomplete choices. */
const maxChoices = 25

/** A chat-input slash command with one string option of its own name. */
export interface SlashCommand {
  readonly name: string
  readonly description: string
  readonly type: 1
  readonly options: ReadonlyArray<{
    readonly name: string
    readonly description: string
    readonly type: 3
    readonly required: true
    readonly autocomplete: true
  }>
}

/** What one interaction is answered with. */
export type InteractionAnswer =
  | { readonly _tag: 'Reply'; readonly text: string }
  | { readonly _tag: 'Update'; readonly text: string }
  | { readonly _tag: 'Choices'; readonly choices: ReadonlyArray<string> }

/** A button under a posted message; `id` is the `custom_id` its press carries back (Discord allows 100 characters). */
export interface MessageButton {
  readonly id: string
  readonly label: string
  readonly style: 'primary' | 'success' | 'danger'
}

/** Discord's button styles, and the one action row (type 1) of buttons (type 2) a message carries. */
const buttonStyles = { primary: 1, success: 3, danger: 4 } as const
const actionRow = (buttons: ReadonlyArray<MessageButton>) => [
  { type: 1, components: buttons.map(button => ({ type: 2, style: buttonStyles[button.style], label: button.label, custom_id: button.id })) },
]

const interactionCallback = (answer: InteractionAnswer) => {
  return Match.valueTags(answer, {
    Reply: answer => ({ type: channelMessage, data: { content: clip(answer.text, maxContent), flags: ephemeral, allowed_mentions: { parse: [] } } }),
    Update: answer => ({ type: updateMessage, data: { content: clip(answer.text, maxContent), components: [], allowed_mentions: { parse: [] } } }),
    Choices: answer => {
      return {
        type: autocompleteResult,
        data: { choices: answer.choices.slice(0, maxChoices).map(choice => ({ name: clip(choice, 100), value: clip(choice, 100) })) },
      }
    },
  })
}

/** How often one call waits out a 429 before giving up: Discord's buckets reset in seconds, not minutes. */
const maxRateLimitWaits = 5

/**
 * A Discord call failed. `message` says what Discord answered (status and its own code, never the token or the text sent)
 * and `hint` names the one repair: invite the bot, grant a permission, or store the token again.
 */
export class DiscordRequestFailed extends Schema.TaggedError<DiscordRequestFailed>()('DiscordRequestFailed', {
  message: Schema.String,
  hint: Schema.String,
  status: Schema.Int,
}) {}

const Created = Schema.Struct({ id: Schema.String })
const decodeCreated = Schema.decodeUnknownEffect(Created)
const decodeHistory = Schema.decodeUnknownEffect(Schema.Array(DiscordMessagePayload))
/** A history message as `earlier` reads it: a thread's starter line names the post it was opened from. */
const EarlierMessage = Schema.Struct({
  ...DiscordMessagePayload.fields,
  message_reference: Schema.optionalKey(Schema.Struct({ channel_id: Schema.optionalKey(Schema.String), message_id: Schema.optionalKey(Schema.String) })),
})
const decodeEarlier = Schema.decodeUnknownEffect(Schema.Array(EarlierMessage))
const decodeEarlierOne = Schema.decodeUnknownEffect(EarlierMessage)
/** Discord's `THREAD_STARTER_MESSAGE`: the first line of a thread opened from a post, empty, pointing at that post. */
const threadStarterMessage = 21
const historyPageSize = 100
const ChannelMessage = Schema.Struct({
  id: Schema.String,
  author: Schema.Struct({ id: Schema.String }),
  content: Schema.String,
  pinned: Schema.optionalKey(Schema.Boolean),
})
export type ChannelMessage = typeof ChannelMessage.Type
const decodeMessages = Schema.decodeUnknownEffect(Schema.Array(ChannelMessage))
const decodeMessage = Schema.decodeUnknownEffect(ChannelMessage)
const decodePins = Schema.decodeUnknownEffect(Schema.Struct({ items: Schema.Array(Schema.Struct({ message: ChannelMessage })) }))

const Application = Schema.Struct({
  id: Schema.String,
  owner: Schema.Struct({ id: Schema.String }),
  team: Schema.optionalKey(Schema.NullOr(Schema.Struct({ members: Schema.Array(Schema.Struct({ user: Schema.Struct({ id: Schema.String }) })) }))),
})
const decodeApplication = Schema.decodeUnknownEffect(Application)
const decodeMe = Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String, username: Schema.optionalKey(Schema.String) }))
const decodeGuilds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })))
const decodeGuild = Schema.decodeUnknownEffect(
  Schema.Struct({ owner_id: Schema.String, roles: Schema.Array(Schema.Struct({ id: Schema.String, permissions: Schema.String })) }),
)
const decodeMember = Schema.decodeUnknownEffect(Schema.Struct({ roles: Schema.Array(Schema.String) }))
const Overwrite = Schema.Struct({ id: Schema.String, type: Schema.Int, allow: Schema.String, deny: Schema.String })
const decodeChannels = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      type: Schema.Int,
      name: Schema.optionalKey(Schema.NullOr(Schema.String)),
      position: Schema.optionalKey(Schema.Int),
      permission_overwrites: Schema.optionalKey(Schema.Array(Overwrite)),
    }),
  ),
)

/** Text and announcement channels: the ones a mirror can open a public thread in. */
const postableTypes: ReadonlySet<number> = new Set([0, 5])
const administrator = 1n << 3n
const viewChannel = 1n << 10n
const sendMessages = 1n << 11n

/**
 * The bot's permissions in one channel, the way Discord computes them: its roles' (or everything, as owner or
 * administrator), then the channel's `@everyone`, role and member overwrites, in that order.
 */
const channelPermissions = (input: {
  readonly guildId: string
  readonly botId: string
  readonly ownerId: string
  readonly roles: ReadonlyMap<string, bigint>
  readonly memberRoles: ReadonlyArray<string>
  readonly overwrites: ReadonlyArray<typeof Overwrite.Type>
}) => {
  if (input.ownerId === input.botId) return ~0n
  const base = input.memberRoles.reduce((all, role) => all | (input.roles.get(role) ?? 0n), input.roles.get(input.guildId) ?? 0n)
  if ((base & administrator) !== 0n) return ~0n
  const apply = (permissions: bigint, overwrites: ReadonlyArray<typeof Overwrite.Type>) => {
    const deny = overwrites.reduce((all, each) => all | BigInt(each.deny), 0n)
    const allow = overwrites.reduce((all, each) => all | BigInt(each.allow), 0n)
    return (permissions & ~deny) | allow
  }
  const everyone = apply(
    base,
    input.overwrites.filter(each => each.id === input.guildId),
  )
  const roles = apply(
    everyone,
    input.overwrites.filter(each => each.type === 0 && each.id !== input.guildId && input.memberRoles.includes(each.id)),
  )
  return apply(
    roles,
    input.overwrites.filter(each => each.type === 1 && each.id === input.botId),
  )
}

/** One channel the bot can view and post in, with its server. */
export interface DiscordChannel {
  readonly channel: string
  readonly name: string
  readonly guild: string
  readonly guildName: string
}
const ErrorBody = Schema.Struct({ code: Schema.optionalKey(Schema.Int), message: Schema.optionalKey(Schema.String) })
const decodeErrorBody = Schema.decodeUnknownEffect(ErrorBody)
const RateLimited = Schema.Struct({ retry_after: Schema.Number })
const decodeRateLimited = Schema.decodeUnknownEffect(RateLimited)

const hintOf = (status: number) => {
  if (status === 401) return 'The bot token was refused: store it again with `notre secrets set DISCORD_BOT_TOKEN`.'
  if (status === 403 || status === 404)
    return 'Invite the bot to the server and give it View Channels, Send Messages, Create Public Threads and Send Messages in Threads on that channel.'
  return 'Retry in a moment; `notre chat-bridge status` shows whether the bot is connected.'
}

const clip = (text: string, limit: number) => (text.length <= limit ? text : `${text.slice(0, limit - 1)}…`)

export interface DiscordRestOptions {
  /** The bot token, resolved server-side from `secret:DISCORD_BOT_TOKEN`; it only ever leaves in the Authorization header. */
  readonly token: Redacted.Redacted<string>
  /** Defaults to {@link discordApi}. */
  readonly baseUrl?: string | undefined
}

/**
 * The Discord calls a mirror needs: open a public thread in a channel, post one message, rename a thread, register and
 * answer its slash commands. Every
 * post disables mentions (`allowed_mentions.parse = []`), so a mirrored line never pings `@everyone` or a person; a 429
 * waits Discord's own `retry_after` and retries, bounded.
 */
export const makeDiscordRest = Effect.fn('discord rest make')(function* (options: DiscordRestOptions) {
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.mapRequest(HttpClientRequest.prependUrl(options.baseUrl ?? discordApi)),
    HttpClient.mapRequest(HttpClientRequest.setHeader('authorization', `Bot ${Redacted.value(options.token)}`)),
  )

  const call = (request: HttpClientRequest.HttpClientRequest, what: string) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one retry after each 429 wait, in order
      for (let attempt = 0; ; attempt++) {
        const response = yield* client
          .execute(request)
          .pipe(
            Effect.mapError(
              error => new DiscordRequestFailed({ message: `${what}: Discord could not be reached (${error._tag})`, hint: hintOf(0), status: 0 }),
            ),
          )
        if (response.status === 429 && attempt < maxRateLimitWaits) {
          const limited = yield* response.json.pipe(
            Effect.flatMap(decodeRateLimited),
            Effect.orElseSucceed(() => ({ retry_after: 1 })),
          )
          yield* Effect.sleep(Duration.millis(Math.ceil(limited.retry_after * 1_000)))
          continue
        }
        if (response.status >= 200 && response.status < 300) return yield* response.json.pipe(Effect.orElseSucceed(() => ({})))
        const body = yield* response.json.pipe(
          Effect.flatMap(decodeErrorBody),
          Effect.orElseSucceed((): typeof ErrorBody.Type => ({})),
        )
        return yield* new DiscordRequestFailed({
          message: `${what}: Discord answered ${response.status}${body.code === undefined ? '' : ` (code ${body.code}${body.message === undefined ? '' : `, ${body.message}`})`}`,
          hint: hintOf(response.status),
          status: response.status,
        })
      }
    })

  const missingId = (what: string) => new DiscordRequestFailed({ message: `${what}: Discord answered without an id`, hint: hintOf(0), status: 0 })

  const unexpected = (what: string) => new DiscordRequestFailed({ message: `${what}: Discord answered in an unexpected shape`, hint: hintOf(0), status: 0 })

  /** One server's channels the bot can view and send in, in Discord's order. */
  const guildChannels = (input: { readonly guild: { readonly id: string; readonly name: string }; readonly botId: string }) =>
    Effect.gen(function* () {
      const id = input.guild.id
      const guild = yield* call(HttpClientRequest.get(`/guilds/${id}`), 'read a Discord server').pipe(
        Effect.flatMap(value => decodeGuild(value).pipe(Effect.mapError(() => unexpected('read a Discord server')))),
      )
      const member = yield* call(HttpClientRequest.get(`/guilds/${id}/members/${input.botId}`), 'read the bot’s roles').pipe(
        Effect.flatMap(value => decodeMember(value).pipe(Effect.mapError(() => unexpected('read the bot’s roles')))),
      )
      const channels = yield* call(HttpClientRequest.get(`/guilds/${id}/channels`), 'read a Discord server’s channels').pipe(
        Effect.flatMap(value => decodeChannels(value).pipe(Effect.mapError(() => unexpected('read a Discord server’s channels')))),
      )

      const roles = new Map(guild.roles.map(role => [role.id, BigInt(role.permissions)]))
      const needed = viewChannel | sendMessages
      return channels
        .filter(channel => postableTypes.has(channel.type))
        .filter(
          channel =>
            (channelPermissions({
              guildId: id,
              botId: input.botId,
              ownerId: guild.owner_id,
              roles,
              memberRoles: member.roles,
              overwrites: channel.permission_overwrites ?? [],
            }) &
              needed) ===
            needed,
        )
        .toSorted((left, right) => (left.position ?? 0) - (right.position ?? 0))
        .map((channel): DiscordChannel => ({ channel: channel.id, name: channel.name ?? channel.id, guild: id, guildName: input.guild.name }))
    })

  return {
    /**
     * Every text or announcement channel, in every server the bot is in, where it can view and send messages: what a
     * person may pick to add. Servers in name order, channels in Discord's order; read one server at a time.
     */
    channels: Effect.gen(function* () {
      const me = yield* call(HttpClientRequest.get('/users/@me'), 'read the bot account').pipe(
        Effect.flatMap(value => decodeMe(value).pipe(Effect.mapError(() => unexpected('read the bot account')))),
      )
      const guilds = yield* call(HttpClientRequest.get('/users/@me/guilds'), 'list the bot’s servers').pipe(
        Effect.flatMap(value => decodeGuilds(value).pipe(Effect.mapError(() => unexpected('list the bot’s servers')))),
      )
      const perGuild = yield* Effect.forEach(guilds, guild => guildChannels({ guild, botId: me.id }))

      return perGuild.flat().toSorted((left, right) => left.guildName.localeCompare(right.guildName))
    }),
    history: (input: { readonly channelId: string; readonly guildId: string; readonly after: string }) =>
      Stream.paginate(input.after, after =>
        Effect.gen(function* () {
          const body = yield* call(
            HttpClientRequest.get(`/channels/${input.channelId}/messages`).pipe(HttpClientRequest.setUrlParams({ after, limit: String(historyPageSize) })),
            'read Discord history',
          ).pipe(
            Effect.mapError(error =>
              error.status === 403
                ? new DiscordRequestFailed({
                    status: error.status,
                    message: error.message,
                    hint: 'Give the bot Read Message History on the mirror’s channel, then reconnect.',
                  })
                : error,
            ),
          )
          const page = yield* decodeHistory(body).pipe(
            Effect.mapError(
              () =>
                new DiscordRequestFailed({
                  status: 0,
                  message: 'Discord returned invalid message history',
                  hint: 'Check `notre chat-bridge status`, then reconnect to retry.',
                }),
            ),
          )

          // Discord returns each `after` page newest first. Even a bot-only page must advance the scan.
          const next = page.length === historyPageSize ? page[0]?.id : undefined
          const messages = page
            .toReversed()
            .filter(message => message.channel_id === input.channelId && isHumanMessage(message))
            .map(message => ({
              id: message.id,
              place: message.channel_id,
              guild: input.guildId,
              ...DiscordAuthor.of(message.author),
              text: message.content,
            }))
          return [messages, next === after ? Option.none() : Option.fromUndefinedOr(next)] as const
        }),
      ),
    /** A public thread in `channelId`, named after the NOTREcode thread: the Discord side of one mirror. */
    startThread: (input: { readonly channelId: string; readonly name: string; readonly fromMessage?: string | undefined }) =>
      call(
        HttpClientRequest.post(
          input.fromMessage === undefined ? `/channels/${input.channelId}/threads` : `/channels/${input.channelId}/messages/${input.fromMessage}/threads`,
        ).pipe(
          HttpClientRequest.bodyJsonUnsafe(
            input.fromMessage === undefined
              ? { name: clip(input.name, maxThreadName), type: publicThread, auto_archive_duration: autoArchiveMinutes }
              : { name: clip(input.name, maxThreadName), auto_archive_duration: autoArchiveMinutes },
          ),
        ),
        'open a Discord thread',
      ).pipe(Effect.flatMap(value => decodeCreated(value).pipe(Effect.mapError(() => missingId('open a Discord thread'))))),
    /** One message, mentions disabled, cut to Discord's 2,000 characters, with its buttons in one row. */
    send: (input: { readonly channelId: string; readonly content: string; readonly buttons?: ReadonlyArray<MessageButton> | undefined }) =>
      call(
        HttpClientRequest.post(`/channels/${input.channelId}/messages`).pipe(
          HttpClientRequest.bodyJsonUnsafe(
            input.buttons === undefined || input.buttons.length === 0
              ? { content: clip(input.content, maxContent), allowed_mentions: { parse: [] } }
              : { content: clip(input.content, maxContent), allowed_mentions: { parse: [] }, components: actionRow(input.buttons) },
          ),
        ),
        'post to Discord',
      ).pipe(Effect.flatMap(value => decodeCreated(value).pipe(Effect.mapError(() => missingId('post to Discord'))))),
    /** The bot's application id, and the Discord accounts that own it: its owner, or every member of the team that owns it. */
    application: call(HttpClientRequest.get('/oauth2/applications/@me'), 'read the bot owner').pipe(
      Effect.flatMap(value => decodeApplication(value).pipe(Effect.mapError(() => missingId('read the bot owner')))),
      Effect.map(application => ({
        id: application.id,
        owners: application.team === null || application.team === undefined ? [application.owner.id] : application.team.members.map(member => member.user.id),
      })),
    ),
    /** Replace this application's slash commands on one server: guild commands show at once, global ones take an hour. */
    registerCommands: (input: { readonly applicationId: string; readonly guildId: string; readonly commands: ReadonlyArray<SlashCommand> }) =>
      call(
        HttpClientRequest.put(`/applications/${input.applicationId}/guilds/${input.guildId}/commands`).pipe(HttpClientRequest.bodyJsonUnsafe(input.commands)),
        'register the slash commands',
      ).pipe(Effect.asVoid),
    /** Answer one interaction: a private line, the pressed button's message rewritten, or the choices while they type. */
    respond: (input: { readonly id: string; readonly token: string; readonly answer: InteractionAnswer }) =>
      call(
        HttpClientRequest.post(`/interactions/${input.id}/${input.token}/callback`).pipe(HttpClientRequest.bodyJsonUnsafe(interactionCallback(input.answer))),
        'answer the slash command',
      ).pipe(Effect.asVoid),
    /**
     * Acknowledge an interaction another server answers later (M60, D146): a slash command gets its private placeholder,
     * a button press a silent acknowledgement. Discord keeps the interaction's token valid for 15 minutes.
     */
    defer: (input: { readonly id: string; readonly token: string; readonly kind: 'command' | 'component' }) =>
      call(
        HttpClientRequest.post(`/interactions/${input.id}/${input.token}/callback`).pipe(
          HttpClientRequest.bodyJsonUnsafe(
            input.kind === 'command' ? { type: deferredChannelMessage, data: { flags: ephemeral } } : { type: deferredUpdateMessage },
          ),
        ),
        'acknowledge the interaction',
      ).pipe(Effect.asVoid),
    /**
     * The answer to a deferred interaction, the Worker's way (`apps/chat-bridge-worker/src/discord.ts`): a slash command's
     * placeholder is edited; a button press gets a private follow-up, or, when it settled the question, its message is
     * rewritten with no buttons left.
     */
    answerDeferred: (input: {
      readonly applicationId: string
      readonly token: string
      readonly kind: 'command' | 'component'
      readonly text: string
      readonly update: boolean
    }) => {
      const base = `/webhooks/${input.applicationId}/${input.token}`
      const content = clip(input.text, maxContent)
      const request =
        input.kind === 'component' && input.update
          ? HttpClientRequest.patch(`${base}/messages/@original`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ content, components: [], allowed_mentions: { parse: [] } }),
            )
          : input.kind === 'command'
            ? HttpClientRequest.patch(`${base}/messages/@original`).pipe(HttpClientRequest.bodyJsonUnsafe({ content, allowed_mentions: { parse: [] } }))
            : HttpClientRequest.post(base).pipe(HttpClientRequest.bodyJsonUnsafe({ content, flags: ephemeral, allowed_mentions: { parse: [] } }))
      return call(request, 'answer the interaction').pipe(Effect.asVoid)
    },
    /**
     * Up to `limit` messages of a channel before `before`, oldest first, people's and the bot's alike (M60, D147): what a
     * server that took a conversation over reads once, so its agent knows what was said before it moved.
     */
    earlier: (input: { readonly channelId: string; readonly before: string; readonly limit: number }) =>
      call(
        HttpClientRequest.get(`/channels/${input.channelId}/messages`).pipe(
          HttpClientRequest.setUrlParams({ before: input.before, limit: String(Math.max(1, Math.min(historyPageSize, input.limit))) }),
        ),
        'read earlier Discord messages',
      ).pipe(
        Effect.flatMap(value => decodeEarlier(value).pipe(Effect.mapError(() => unexpected('read earlier Discord messages')))),
        // A thread opened from a post starts with Discord's empty starter line; the post itself, usually the question the
        // whole conversation answers, stays in the parent channel, so it is read there and takes that line's place.
        // Unreadable (deleted, no access), it is left out and the rest still comes.
        Effect.flatMap(page =>
          Effect.forEach(page.toReversed(), message => {
            const reference = message.message_reference
            if (message.type !== threadStarterMessage || reference?.channel_id === undefined || reference.message_id === undefined)
              return Effect.succeed(message)
            return call(
              HttpClientRequest.get(`/channels/${reference.channel_id}/messages/${reference.message_id}`),
              'read the post that opened the thread',
            ).pipe(
              Effect.flatMap(value => decodeEarlierOne(value)),
              Effect.orElseSucceed(() => message),
            )
          }),
        ),
        Effect.map(messages =>
          messages
            .filter(message => message.content.trim() !== '')
            .map(message => ({
              id: message.id,
              authorName: DiscordAuthor.of(message.author).authorName,
              text: message.content,
              bot: !isHumanMessage(message),
            })),
        ),
      ),
    /** The bot's own user id and name. */
    me: call(HttpClientRequest.get('/users/@me'), 'read the bot user').pipe(
      Effect.flatMap(value => decodeMe(value).pipe(Effect.mapError(() => missingId('read the bot user')))),
      Effect.map(user => ({ id: user.id, name: user.username ?? user.id })),
    ),
    /** The newest messages of a channel, newest first (needs Read Message History). */
    recentMessages: (channelId: string) =>
      call(
        HttpClientRequest.get(`/channels/${channelId}/messages`).pipe(HttpClientRequest.setUrlParam('limit', String(historyPageSize))),
        'read a Discord channel',
      ).pipe(Effect.flatMap(value => decodeMessages(value).pipe(Effect.mapError(() => missingId('read a Discord channel'))))),
    /** One message of a channel, or nothing when it was deleted (needs Read Message History). */
    message: (input: { readonly channelId: string; readonly messageId: string }) =>
      call(HttpClientRequest.get(`/channels/${input.channelId}/messages/${input.messageId}`), 'read a Discord message').pipe(
        Effect.flatMap(value => decodeMessage(value).pipe(Effect.mapError(() => unexpected('read a Discord message')))),
        Effect.map((message): ChannelMessage | undefined => message),
        Effect.catchIf(
          error => error.status === 404,
          () => Effect.succeed(undefined),
        ),
      ),
    /** The pinned messages of a channel, newest pin first (needs Read Message History). */
    pinnedMessages: (channelId: string) =>
      call(HttpClientRequest.get(`/channels/${channelId}/messages/pins`), 'read a Discord channel’s pins').pipe(
        Effect.flatMap(value => decodePins(value).pipe(Effect.mapError(() => unexpected('read a Discord channel’s pins')))),
        Effect.map(page => page.items.map(item => ({ id: item.message.id, author: item.message.author, content: item.message.content, pinned: true }))),
      ),
    /** Pin one message (needs Pin Messages in that channel). */
    pin: (input: { readonly channelId: string; readonly messageId: string }) =>
      call(HttpClientRequest.put(`/channels/${input.channelId}/messages/pins/${input.messageId}`), 'pin a Discord message').pipe(Effect.asVoid),
    /** Replace the text of one of the bot's own messages. */
    edit: (input: { readonly channelId: string; readonly messageId: string; readonly content: string }) =>
      call(
        HttpClientRequest.patch(`/channels/${input.channelId}/messages/${input.messageId}`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ content: clip(input.content, maxContent), allowed_mentions: { parse: [] } }),
        ),
        'edit a Discord message',
      ).pipe(Effect.asVoid),
    /** Delete one of the bot's own messages. */
    remove: (input: { readonly channelId: string; readonly messageId: string }) =>
      call(HttpClientRequest.delete(`/channels/${input.channelId}/messages/${input.messageId}`), 'delete a Discord message').pipe(Effect.asVoid),
    /** A thread's new name, after the NOTREcode thread was renamed or the mirror is closed. */
    rename: (input: { readonly channelId: string; readonly name: string }) =>
      call(
        HttpClientRequest.patch(`/channels/${input.channelId}`).pipe(HttpClientRequest.bodyJsonUnsafe({ name: clip(input.name, maxThreadName) })),
        'rename a Discord thread',
      ).pipe(Effect.asVoid),
  }
})

export type DiscordRest = Effect.Success<ReturnType<typeof makeDiscordRest>>
