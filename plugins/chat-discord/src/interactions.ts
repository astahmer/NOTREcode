import { Effect, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpServerResponse } from 'effect/http'
import { verifyInteractionSignature } from '@notrecode/chat-relay/discord-signature'

/**
 * `POST /chat/discord/interactions` for `notre serve`: Discord's HTTP interaction endpoint. Every request carries an
 * Ed25519 signature over `timestamp + raw body`, made with the application's key (`secret:discord-public-key`), so an
 * unverified request is refused before it reaches anything. What a verified request may do lives in the chat-bridge
 * plugin; this module is the transport and its policy gate: acknowledge inside Discord's three seconds, answer once as
 * a follow-up, and let only the person who asked for a run answer its approval button.
 *
 * Mounting is one line, because the handler returns a reply rather than reading a socket:
 *
 * ```ts
 * HttpRouter.post(interactionsPath, () =>
 *   Effect.gen(function* () {
 *     const request = yield* HttpServerRequest.HttpServerRequest
 *     return replyResponse(
 *       yield* handleInteraction(options, {
 *         signature: request.headers['x-signature-ed25519'],
 *         timestamp: request.headers['x-signature-timestamp'],
 *         body: yield* request.text,
 *       }),
 *     )
 *   }),
 * )
 * ```
 */

/** Where Discord posts interactions: the "Interactions Endpoint URL" of the application, minus its origin. */
export const interactionsPath = '/chat/discord/interactions'

/** Discord's interaction types, and the two this endpoint answers. */
const ping = 1
const applicationCommand = 2
const messageComponent = 3

/** Discord's response types: pong, a message, a deferred message, and an update of the message the button is on. */
const pong = 1
const channelMessage = 4
const deferredMessage = 5
const deferredUpdate = 6

/** An ephemeral reply is visible only to the person who triggered it. */
const ephemeralFlag = 64

/** The commands this endpoint accepts, in the order a refusal lists them. */
const slashCommands = ['ask', 'subscribe', 'unsubscribe', 'status', 'link'] as const
type SlashCommandName = (typeof slashCommands)[number]

/** Discord's limit on ordinary message text; a longer answer is cut, not refused. */
const maxContent = 2_000

/**
 * A chat command could not run: `message` says what happened and `hint` names the one next step, in the person's words.
 * The route posts both, so a Discord user is never left with a dead end.
 */
export class ChatRefusal extends Schema.TaggedError<ChatRefusal>()('ChatRefusal', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Where an interaction arrived: the bot installation, its guild (or a DM), and the channel or thread. */
interface ChatPlace {
  readonly installation: string
  readonly guild: string
  readonly channel: string
}

/** One slash command, addressed by the Discord user who typed it. */
export interface SlashCall {
  readonly command: SlashCommandName
  readonly actor: string
  readonly place: ChatPlace
  readonly text?: string | undefined
}

/** One approval a run is waiting on: only `requester`, the chat user who asked for the run, may answer it. */
export interface ChatApproval {
  readonly id: string
  readonly requester: string
  readonly status: 'pending' | 'decided'
}

/**
 * The chat-bridge seam behind the endpoint: the operations of `plugins/chat-bridge` (`chat.*`, `chat.link`) and its
 * approval record (`src/approvals.ts`). This module owns the transport, the signature and the requester rule; the
 * bridge owns who may run what and decides through the existing approval operation.
 */
export interface ChatInteractions {
  readonly command: (call: SlashCall) => Effect.Effect<string, ChatRefusal>
  readonly approval: (approvalId: string) => Effect.Effect<ChatApproval | undefined>
  readonly decide: (input: { readonly approvalId: string; readonly actor: string; readonly decision: 'allow' | 'deny' }) => Effect.Effect<void, ChatRefusal>
}

export interface DiscordInteractionsOptions {
  /** The application's Ed25519 public key, hex: `secret:discord-public-key`, resolved server-side. */
  readonly publicKey: string
  /** The application id, which addresses its webhook follow-ups. */
  readonly applicationId: string
  /** This bot installation, which scopes the chat participant ids the bridge records. */
  readonly installation: string
  /** Discord's API root; a test points it at a loopback socket. */
  readonly apiBaseUrl?: string | undefined
  readonly chat: ChatInteractions
}

/** One interaction as it arrived: the headers Discord signed the raw body with, and that body. */
export interface SignedInteraction {
  readonly signature?: string | undefined
  readonly timestamp?: string | undefined
  readonly body: string
}

/** What to answer, before it becomes an `HttpServerResponse`: a status, a content type and the exact body. */
export interface InteractionReply {
  readonly status: number
  readonly contentType: string
  readonly body: string
}

const defaultApiBaseUrl = 'https://discord.com/api/v10'

const json = (value: Schema.Json, status = 200): InteractionReply => ({ status, contentType: 'application/json', body: JSON.stringify(value) })

/** A reply only the person who triggered it sees, which is where a refusal goes. */
const privately = (content: string): InteractionReply => json({ type: channelMessage, data: { content, flags: ephemeralFlag } })

/** The message a follow-up writes into the placeholder: its text, and the flags that keep it private. */
interface FollowUpBody {
  readonly content: string
  readonly flags?: number | undefined
}

/**
 * `POST` or `PATCH` of one follow-up: Discord hands back a token that addresses the placeholder the acknowledgement
 * created, and `@original` is that placeholder. A refused follow-up is logged, never retried blindly: a duplicate
 * answer in a thread is worse than a missing one the operator can see.
 */
const followUp = Effect.fn('follow up')(function* (options: DiscordInteractionsOptions, token: string, body: FollowUpBody) {
  const client = yield* HttpClient.HttpClient
  const url = `${options.apiBaseUrl ?? defaultApiBaseUrl}/webhooks/${options.applicationId}/${token}/messages/@original`
  const response = yield* client.execute(HttpClientRequest.patch(url).pipe(HttpClientRequest.bodyJsonUnsafe(body)))
  if (response.status >= 400) yield* Effect.logWarning('a discord follow-up was refused', { status: response.status })
})

/** Discord's raw body already arrived; a body that is not JSON is not an interaction anyone signed. */
const parse = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

const user = Schema.Struct({ id: Schema.String })
const promptOption = Schema.Struct({ name: Schema.String, type: Schema.Int, value: Schema.optionalKey(Schema.String) })
const groupOption = Schema.Struct({
  name: Schema.String,
  type: Schema.Int,
  options: Schema.optionalKey(Schema.Array(promptOption)),
})

/** The fields of an interaction this endpoint reads; everything else Discord sends is ignored, not refused. */
const interaction = Schema.Struct({
  application_id: Schema.optionalKey(Schema.String),
  type: Schema.Int,
  token: Schema.optionalKey(Schema.String),
  guild_id: Schema.optionalKey(Schema.String),
  channel_id: Schema.optionalKey(Schema.String),
  member: Schema.optionalKey(Schema.Struct({ user })),
  data: Schema.optionalKey(
    Schema.Struct({
      custom_id: Schema.optionalKey(Schema.String),
      options: Schema.optionalKey(Schema.Array(groupOption)),
    }),
  ),
})

type Interaction = typeof interaction.Type

const placeOf = (options: DiscordInteractionsOptions, payload: Interaction): ChatPlace => ({
  installation: options.installation,
  guild: payload.guild_id ?? 'direct',
  channel: payload.channel_id ?? 'direct',
})

const actorOf = (payload: Interaction): string | undefined => payload.member?.user.id

/** The subcommand and prompt a `/notre …` invocation carries: Discord nests them under the group command's options. */
const subcommandOf = (payload: Interaction) => {
  const group = payload.data?.options?.find(option => option.type === 1)
  if (group === undefined) return undefined
  const name = slashCommands.find(command => command === group.name)
  if (name === undefined) return undefined
  const prompt = group.options?.find(option => option.name === 'prompt' && option.type === 3)?.value
  return { name, prompt }
}

/**
 * A verified slash command: acknowledge at once, then run through the bridge and answer as a single follow-up.
 * `ask` is public in the thread it was typed in; the setup commands are private, because their answer is a link code,
 * a binding list or a status that is only the asker's business.
 */
const runCommand = Effect.fn('command run')(function* (options: DiscordInteractionsOptions, payload: Interaction) {
  const actor = actorOf(payload)
  const subcommand = subcommandOf(payload)
  const token = payload.token
  if (actor === undefined || subcommand === undefined) {
    return privately(`Pick one of /notre ask, /notre subscribe, /notre unsubscribe, /notre status, /notre link.`)
  }
  // Without a token Discord gave us nowhere to answer; a silent acknowledgement would leave the asker waiting.
  if (token === undefined) return privately('Discord sent no follow-up token. Try /notre ask again, or ask in notrecode.')
  const place = placeOf(options, payload)
  const call: SlashCall = { command: subcommand.name, actor, place, ...(subcommand.prompt === undefined ? {} : { text: subcommand.prompt }) }
  const isPrivate = subcommand.name !== 'ask'
  const answer = options.chat.command(call).pipe(
    Effect.map(text => ({ content: text.slice(0, maxContent), ...(isPrivate ? { flags: ephemeralFlag } : {}) })),
    Effect.catchTag('ChatRefusal', refusal => Effect.succeed({ content: `${refusal.message}\n${refusal.hint}`.slice(0, maxContent), flags: ephemeralFlag })),
    Effect.flatMap(body => followUp(options, token, body)),
    Effect.catchCause(cause => Effect.logWarning('a discord follow-up could not be delivered', { cause })),
  )
  // Forked, so Discord receives its acknowledgement inside the three seconds whatever the bridge does.
  yield* Effect.forkDetach(answer, { startImmediately: true })

  return json(isPrivate ? { type: deferredMessage, data: { flags: ephemeralFlag } } : { type: deferredMessage })
})

/**
 * A button click on a run approval. `custom_id` is the approval id, optionally suffixed `:allow` or `:deny` (a bare id
 * allows, which is what the primary button carries). Only the requester answers: anyone else is told privately, and
 * nothing is decided, so the run keeps waiting for the person it asked.
 */
const runButton = Effect.fn('button run')(function* (options: DiscordInteractionsOptions, payload: Interaction) {
  const customId = payload.data?.custom_id
  if (customId === undefined) return privately('This button carries no permission request. Run `notre inbox` to answer it in notrecode.')
  const separator = customId.lastIndexOf(':')
  const suffix = customId.slice(separator + 1)
  const decision = suffix === 'deny' ? 'deny' : 'allow'
  const approvalId = suffix === 'allow' || suffix === 'deny' ? customId.slice(0, separator) : customId
  const actor = actorOf(payload)
  const token = payload.token
  if (actor === undefined) return privately('Discord sent no user with this click. Answer the permission request with `notre inbox` instead.')
  if (token === undefined) return privately('Discord sent no follow-up token. Answer the permission request with `notre inbox`.')
  const approval = yield* options.chat.approval(approvalId)
  if (approval === undefined || approval.status !== 'pending') {
    return privately(`That permission request is no longer waiting. Run \`notre inbox\` to see what is.`)
  }
  if (approval.requester !== actor) {
    return privately(`Only ${approval.requester}, who asked for this run, can answer it. Nothing changed; ask them to answer it in notrecode.`)
  }
  const settled = options.chat.decide({ approvalId, actor, decision }).pipe(
    Effect.flatMap(() => followUp(options, token, { content: decision === 'allow' ? 'Approved.' : 'Denied.' })),
    Effect.catchTag('ChatRefusal', refusal =>
      followUp(options, token, { content: `${refusal.message}\n${refusal.hint}`.slice(0, maxContent), flags: ephemeralFlag }),
    ),
    Effect.catchCause(cause => Effect.logWarning('an approval answer could not be delivered', { cause })),
  )
  yield* Effect.forkDetach(settled, { startImmediately: true })

  return json({ type: deferredUpdate })
})

/**
 * One interaction: verify, then answer. The signature comes first and covers everything after it, so a forged body,
 * a foreign key, a replayed body with another timestamp or a missing header is refused with 401 before any command,
 * approval or network call happens.
 */
export const handleInteraction = Effect.fn('discord interaction handle')(function* (options: DiscordInteractionsOptions, request: SignedInteraction) {
  const signature = request.signature
  const timestamp = request.timestamp
  const signed =
    signature !== undefined &&
    timestamp !== undefined &&
    (yield* verifyInteractionSignature({ publicKey: options.publicKey, signature, timestamp, body: request.body }))
  if (!signed) return { status: 401, contentType: 'text/plain', body: 'invalid request signature' } satisfies InteractionReply

  const decoded = parse(request.body)
  if (decoded._tag === 'None') return { status: 400, contentType: 'text/plain', body: 'unreadable interaction' } satisfies InteractionReply
  const payload = yield* Schema.decodeUnknownEffect(interaction)(decoded.value).pipe(Effect.orElseSucceed(() => undefined))
  if (payload === undefined) return { status: 400, contentType: 'text/plain', body: 'unreadable interaction' } satisfies InteractionReply

  switch (payload.type) {
    case ping:
      return json({ type: pong })
    case applicationCommand:
      return yield* runCommand(options, payload)
    case messageComponent:
      return yield* runButton(options, payload)
    default:
      return privately(`This bot does not answer that kind of interaction. Try /notre ask, or run \`notre chat bindings\`.`)
  }
})

/** The reply as the server writes it: a status, a content type and the body Discord parses. */
export const replyResponse = (reply: InteractionReply) => HttpServerResponse.text(reply.body, { status: reply.status, contentType: reply.contentType })
