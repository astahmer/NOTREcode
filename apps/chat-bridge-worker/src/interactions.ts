import { verifyInteractionSignature } from '@notrecode/chat-relay/discord-signature'
import { Effect, Schema } from 'effect'
import { RelayCommand, type RelayComponent } from '@notrecode/chat-relay/relay-wire'

/** Discord's interaction types this endpoint answers. */
const ping = 1
const applicationCommand = 2
const messageComponent = 3
const autocomplete = 4

/** Discord's response types. */
const pong = 1
const channelMessage = 4
const deferredMessage = 5
const deferredUpdate = 6
const autocompleteResult = 8

const ephemeral = 64
const maxChoices = 25

/** A signed request older or newer than this is refused: a captured request cannot be replayed later. */
export const replayWindowSeconds = 300

const Option = Schema.Struct({
  name: Schema.String,
  type: Schema.Int,
  value: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  focused: Schema.optionalKey(Schema.Boolean),
})

/** The fields this endpoint reads; everything else Discord sends is ignored, not refused. */
const Interaction = Schema.Struct({
  id: Schema.String,
  type: Schema.Int,
  token: Schema.optionalKey(Schema.String),
  guild_id: Schema.optionalKey(Schema.String),
  channel_id: Schema.optionalKey(Schema.String),
  member: Schema.optionalKey(Schema.Struct({ user: Schema.Struct({ id: Schema.String }) })),
  user: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
  data: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      custom_id: Schema.optionalKey(Schema.String),
      options: Schema.optionalKey(Schema.Array(Option)),
    }),
  ),
})
const decodeInteraction = Schema.decodeUnknownOption(Schema.fromJsonString(Interaction))
const decodeCommandName = Schema.decodeUnknownOption(RelayCommand.fields.name)

/** What the endpoint does with one verified interaction. */
export type InteractionDecision =
  /** Answer Discord right away and keep nothing. */
  | { readonly _tag: 'Reply'; readonly status: number; readonly body: unknown }
  /** Acknowledge (`ack`), keep the token in the object to answer later, and hand the event to the server. */
  | {
      readonly _tag: 'Relay'
      readonly ack: unknown
      readonly id: string
      readonly token: string
      readonly place: string
      readonly event:
        | { readonly _tag: 'Command'; readonly command: typeof RelayCommand.Type }
        | { readonly _tag: 'Component'; readonly component: typeof RelayComponent.Type }
    }

const privately = (content: string): InteractionDecision => ({
  _tag: 'Reply',
  status: 200,
  body: { type: channelMessage, data: { content, flags: ephemeral } },
})
const unreadable: InteractionDecision = { _tag: 'Reply', status: 400, body: { message: 'unreadable interaction' } }

/**
 * Routes one verified interaction body. `PING` is answered with `PONG`; an autocomplete from `choices` (what the server
 * last published, filtered by what is typed); a slash command (`/model`, `/effort`, `/profile`) or a button press is
 * acknowledged privately and relayed. Nothing here decides who may change a route: the server's policy does, as it does
 * for Gateway interactions.
 */
export const routeInteraction = (input: { readonly body: string; readonly choices: (name: string) => ReadonlyArray<string> }): InteractionDecision => {
  const decoded = decodeInteraction(input.body)
  if (decoded._tag === 'None') return unreadable
  const payload = decoded.value
  if (payload.type === ping) return { _tag: 'Reply', status: 200, body: { type: pong } }
  const actor = payload.member?.user.id ?? payload.user?.id
  const place = payload.channel_id
  if (actor === undefined || place === undefined) return privately('Use this in a server channel the bridge watches.')
  const option = payload.data?.options?.find(each => each.name === payload.data?.name) ?? payload.data?.options?.[0]
  const value = option?.value === undefined ? '' : String(option.value)
  if (payload.type === autocomplete) {
    const typed = value.toLowerCase()
    const offered = input
      .choices(payload.data?.name ?? '')
      .filter(choice => choice.toLowerCase().includes(typed))
      .slice(0, maxChoices)
    return { _tag: 'Reply', status: 200, body: { type: autocompleteResult, data: { choices: offered.map(choice => ({ name: choice, value: choice })) } } }
  }
  const token = payload.token
  if (token === undefined) return privately('Discord sent no follow-up token. Send the command again.')
  if (payload.type === applicationCommand) {
    const name = decodeCommandName(payload.data?.name)
    if (name._tag === 'None') return privately('Use /model, /effort or /profile in a mirrored thread.')
    return {
      _tag: 'Relay',
      ack: { type: deferredMessage, data: { flags: ephemeral } },
      id: payload.id,
      token,
      place,
      event: { _tag: 'Command', command: { id: payload.id, kind: 'run', name: name.value, value, place, authorId: actor } },
    }
  }
  if (payload.type === messageComponent && payload.data?.custom_id !== undefined) {
    return {
      _tag: 'Relay',
      ack: { type: deferredUpdate },
      id: payload.id,
      token,
      place,
      event: { _tag: 'Component', component: { id: payload.id, customId: payload.data.custom_id, place, authorId: actor } },
    }
  }
  return privately('This interaction is not handled by the bridge.')
}

/**
 * The Worker's gate: a valid Ed25519 signature from the application's key, inside the replay window. Runs before any
 * Durable Object is woken, so forged traffic costs one Worker request and nothing else.
 */
export const verifyInteraction = Effect.fn('chat-bridge-worker interaction verify')(function* (input: {
  readonly publicKey: string
  readonly signature: string | null
  readonly timestamp: string | null
  readonly body: string
  readonly nowMs: number
}) {
  if (input.signature === null || input.timestamp === null) return false
  const seconds = Number(input.timestamp)
  if (!Number.isFinite(seconds) || Math.abs(input.nowMs / 1_000 - seconds) > replayWindowSeconds) return false
  return yield* verifyInteractionSignature({ publicKey: input.publicKey, signature: input.signature, timestamp: input.timestamp, body: input.body })
})
